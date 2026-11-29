// The Worker entry point for a Swift worker. `swift package worker-build`
// writes it to build/worker/worker.mjs after JavaScriptKit's runtime.mjs
// (which defines SwiftRuntime), because celld's no_bundle mode takes a single
// JavaScript file, and appends the default export and any Durable Object
// classes, generated from the module's exports.
//
// workerd and celld (like Wrangler) resolve a `.wasm` import to a compiled
// `WebAssembly.Module`.
import wasmModule from "./WorkerKit.wasm";

const WASI_EBADF = 8;
const WASI_EINVAL = 28;
const WASI_ENOSYS = 52;

// stdout and stderr are byte streams across fd_write calls: a UTF-8 sequence
// or a line may span several writes. Each keeps its own decoder and logs
// complete lines; flushConsole() logs the rest when a request finishes.
const MAX_PENDING_OUTPUT = 8192;

class ConsoleStream {
  constructor(log) {
    this.log = log;
    this.decoder = new TextDecoder();
    this.pending = "";
  }

  write(bytes) {
    this.pending += this.decoder.decode(bytes, { stream: true });
    const lines = this.pending.split("\n");
    this.pending = lines.pop();
    for (const line of lines) {
      this.log(line);
    }
    if (this.pending.length > MAX_PENDING_OUTPUT) {
      this.log(this.pending);
      this.pending = "";
    }
  }

  // Logs the decoded text so far. The decoder keeps any partial UTF-8
  // sequence, because a concurrent request may still be writing its rest.
  flush() {
    if (this.pending) {
      this.log(this.pending);
      this.pending = "";
    }
  }
}

const streams = {
  1: new ConsoleStream((line) => console.log(line)),
  2: new ConsoleStream((line) => console.error(line)),
};

function flushConsole() {
  streams[1].flush();
  streams[2].flush();
}

// Runs `call`, then logs output left without a final newline once no other
// call is still running: an overlapping request may be mid-way through the
// same line.
let callsInFlight = 0;

async function flushingConsole(call) {
  callsInFlight += 1;
  try {
    return await call();
  } finally {
    callsInFlight -= 1;
    if (callsInFlight === 0) {
      flushConsole();
    }
  }
}

// Workers runtimes provide no WASI. Give the Swift runtime the few calls it
// makes and stub every other import the module declares.
function buildImportObject(module, swift, getMemory) {
  const view = () => new DataView(getMemory().buffer);
  const zeroCounts = (countPointer, sizePointer) => {
    view().setUint32(countPointer, 0, true);
    view().setUint32(sizePointer, 0, true);
    return 0;
  };
  const wasi = {
    args_sizes_get: zeroCounts,
    args_get: () => 0,
    environ_sizes_get: zeroCounts,
    environ_get: () => 0,
    clock_time_get(clockId, _precision, resultPointer) {
      let nanoseconds;
      if (clockId === 0) {
        nanoseconds = BigInt(Date.now()) * 1_000_000n; // realtime
      } else if (clockId === 1) {
        nanoseconds = BigInt(Math.round(performance.now() * 1_000_000)); // monotonic
      } else {
        return WASI_EINVAL;
      }
      view().setBigUint64(resultPointer, nanoseconds, true);
      return 0;
    },
    random_get(pointer, length) {
      // getRandomValues fills at most 65,536 bytes per call; WASI allows more.
      for (let offset = 0; offset < length; offset += 65_536) {
        const chunk = Math.min(65_536, length - offset);
        crypto.getRandomValues(new Uint8Array(getMemory().buffer, pointer + offset, chunk));
      }
      return 0;
    },
    fd_write(fd, iovs, iovsLength, writtenPointer) {
      const stream = streams[fd];
      if (!stream) {
        return WASI_EBADF;
      }
      let written = 0;
      for (let index = 0; index < iovsLength; index += 1) {
        const pointer = view().getUint32(iovs + index * 8, true);
        const length = view().getUint32(iovs + index * 8 + 4, true);
        stream.write(new Uint8Array(getMemory().buffer, pointer, length));
        written += length;
      }
      view().setUint32(writtenPointer, written, true);
      return 0;
    },
    proc_exit(code) {
      throw new Error(`Swift Wasm module exited with code ${code}`);
    },
  };

  const importObject = { javascript_kit: swift.wasmImports };
  for (const { module: moduleName, name, kind } of WebAssembly.Module.imports(module)) {
    if (kind !== "function") {
      continue;
    }
    importObject[moduleName] ??= {};
    importObject[moduleName][name] ??= moduleName === "wasi_snapshot_preview1"
      ? (wasi[name] ?? (() => WASI_ENOSYS))
      : () => {
          throw new Error(`Unexpected call to ${moduleName}.${name}`);
        };
  }
  return importObject;
}

async function start() {
  const module = wasmModule instanceof WebAssembly.Module
    ? wasmModule
    : await WebAssembly.compile(wasmModule);
  const swift = new SwiftRuntime();
  let memory;
  const instance = await WebAssembly.instantiate(
    module,
    buildImportObject(module, swift, () => memory),
  );
  memory = instance.exports.memory;

  // JavaScriptKit's imports need the instance, and static constructors may
  // already call them, so install it first (as JavaScriptKit's own loader
  // does). Then run the constructors: SwiftPM links the module with
  // `-mexec-model=reactor`, and a reactor runs them through `_initialize`
  // before any other export.
  swift.setInstance(instance);
  instance.exports._initialize?.();

  // A reactor module does not export `main`, so SwiftRuntime.main() would not
  // reach Swift. Instead:
  // - `@Event(.fetch)` generates `workers_js_main`, which registers
  //   globalThis.__workerKitFetch;
  // - each `@DurableObject` class generates a `workers_do:<Class>` export,
  //   which registers its factory in globalThis.__workerKitDurableObjects;
  // - each top-level `@RPC` function generates a `workers_rpc:<name>` export,
  //   which registers it in globalThis.__workerKitRPC;
  // - `@Event(.email)` generates `workers_event:email`, which registers
  //   globalThis.__workerKitEmail.
  instance.exports.workers_js_main?.();
  for (const [name, value] of Object.entries(instance.exports)) {
    const isEntryPoint = name.startsWith("workers_do:") || name.startsWith("workers_rpc:") || name.startsWith("workers_event:");
    if (isEntryPoint && typeof value === "function") {
      value();
    }
  }
}

let started;

function ensureStarted() {
  started ??= start().catch((error) => {
    started = undefined;
    throw error;
  });
  return started;
}

// Called by the Durable Object classes that `worker-build` appends to this
// module: creates the Swift object and returns its fetch/alarm/WebSocket/rpc
// entry points.
async function __workerKitDurableObject(name, ctx, env) {
  await ensureStarted();
  const factory = globalThis.__workerKitDurableObjects?.[name];
  if (typeof factory !== "function") {
    throw new Error(`The Swift worker has no @DurableObject class ${name}`);
  }
  const object = factory(trackingWaitUntil(ctx), env);
  return {
    fetch: (request) => flushingConsole(() => object.fetch(request)),
    alarm: () => flushingConsole(() => object.alarm()),
    webSocketMessage: (ws, message) => flushingConsole(() => object.webSocketMessage(ws, message)),
    webSocketClose: (ws, code, reason, wasClean) =>
      flushingConsole(() => object.webSocketClose(ws, code, reason, wasClean)),
    webSocketError: (ws, error) => flushingConsole(() => object.webSocketError(ws, error)),
    rpc: (method, args) => flushingConsole(() => object.rpc(method, args)),
  };
}

// The worker's fetch handler. `worker-build` appends the default export that
// calls it, as a plain object or, when the worker has top-level `@RPC`
// functions, as a WorkerEntrypoint class.
async function __workerKitFetch(request, env, ctx) {
  await ensureStarted();
  const handler = globalThis.__workerKitFetch;
  if (typeof handler !== "function") {
    throw new Error("The Swift worker has no @Event(.fetch) function");
  }
  return flushingConsole(() => handler(request, env, trackingWaitUntil(ctx)));
}

// The worker's email handler. `worker-build` adds it to the default export
// when the module has an `@Event(.email)` function.
async function __workerKitEmail(message, env, ctx) {
  await ensureStarted();
  const handler = globalThis.__workerKitEmail;
  if (typeof handler !== "function") {
    throw new Error("The Swift worker has no @Event(.email) function");
  }
  return flushingConsole(() => handler(message, env, trackingWaitUntil(ctx)));
}

// Makes the runtime's EmailMessage for Swift's `EmailMessage`.
// cloudflare:email is imported on first use rather than at the top of this
// module: plain workerd can't load it, and a worker that never sends mail
// shouldn't fail to start because of it. A host without it (such as a test
// harness) may assign its own function here.
globalThis.__workerKitEmailMessage ??= async (from, to, raw) => {
  const { EmailMessage } = await import("cloudflare:email");
  return new EmailMessage(from, to, raw);
};

// Work passed to ctx.waitUntil outlives the handler and may still write to
// stdout/stderr, so it counts as a call in flight until it settles.
function trackingWaitUntil(ctx) {
  if (!ctx) {
    return ctx;
  }
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "waitUntil") {
        return (promise) => target.waitUntil(flushingConsole(() => promise));
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Calls the top-level `@RPC` function `name`.
async function __workerKitRPC(name, args) {
  await ensureStarted();
  const rpc = globalThis.__workerKitRPC?.[name];
  if (typeof rpc !== "function") {
    throw new Error(`The Swift worker has no @RPC function ${name}`);
  }
  return flushingConsole(() => rpc(args));
}
