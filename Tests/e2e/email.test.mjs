// End-to-end tests for email: `@Event(.email)` and the `send_email` binding
// wrappers in the built worker (Sources/HelloWorker), on workerd.
//
// workerd has no way to deliver an inbound email or to send one, so a driver
// module (below) serves as the main module instead: it imports worker.mjs,
// calls the generated `email` handler with a stand-in ForwardableEmailMessage
// that records what the Swift code did with it, and gives the worker a
// stand-in send_email binding and EmailMessage class. Cloudflare's real
// objects are not involved; what is tested is the generated entry point,
// the shim and the Swift wrappers.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimes, serve } from "./harness.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workerDirectory = resolve(root, process.env.WORKER_DIR ?? "build/worker");
const built = existsSync(join(workerDirectory, "WorkerKit.wasm"));

const driver = `
import Worker from "./worker.mjs";

// Stands in for cloudflare:email's EmailMessage, which workerd can't load.
globalThis.__workerKitEmailMessage = async (from, to, raw) => ({
  from, to, raw: new TextDecoder().decode(raw),
});

// The runtime's message and send_email binding can be RPC stubs, where
// every property of a method is itself a remote call: calling a method with
// method.apply(...) fails there. These stand-ins fail the same way, so only
// a call made without .apply (through Reflect.apply) reaches them.
function rpcMethod(method) {
  for (const name of ["apply", "call", "bind"]) {
    Object.defineProperty(method, name, {
      value() {
        throw new TypeError(\`The RPC receiver does not implement the method "\${name}".\`);
      },
    });
  }
  return method;
}

function stubMessage({ from, to, raw }) {
  const calls = [];
  const headers = new Headers();
  for (const line of raw.split("\\r\\n\\r\\n")[0].split("\\r\\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  const bytes = new TextEncoder().encode(raw);
  return {
    calls,
    message: {
      from, to, headers, rawSize: bytes.length,
      raw: new Response(bytes).body,
      setReject: rpcMethod((reason) => { calls.push({ setReject: reason }); }),
      forward: rpcMethod(async (recipient, extra) => {
        calls.push({ forward: recipient, headers: extra ? Object.fromEntries(extra) : null });
      }),
      reply: rpcMethod(async (message) => { calls.push({ reply: message }); }),
    },
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const sent = [];
    const binding = { send: rpcMethod(async (message) => { sent.push(message); }) };
    const testEnv = Object.create(env, { EMAIL: { value: binding } });
    const worker = new Worker(ctx, testEnv);

    if (url.pathname === "/deliver") {
      const { calls, message } = stubMessage({
        from: url.searchParams.get("from"), to: url.searchParams.get("to"), raw: await request.text(),
      });
      try {
        await worker.email(message);
      } catch (error) {
        return Response.json({ threw: String(error), calls });
      }
      return Response.json({ calls });
    }
    const response = await worker.fetch(new Request(new URL(url.pathname.replace(/^\\/send/, "/email/send"), url), request));
    return Response.json({ status: response.status, body: await response.text(), sent });
  },
};
`;

const raw = [
  "From: Alice <alice@example.org>",
  "To: someone@example.com",
  "Subject: Hello",
  "Message-ID: <hello@example.org>",
  "",
  "Hi there.",
  "",
].join("\r\n");

describe("email on workerd", { skip: (!runtimes.includes("workerd") && "workerd is not in E2E_RUNTIMES") || (!built && `no built worker in ${workerDirectory}`) }, () => {
  let server;

  before(async () => {
    server = await serve("workerd", {
      "driver.mjs": driver,
      "worker.mjs": await readFile(join(workerDirectory, "worker.mjs")),
      "WorkerKit.wasm": await readFile(join(workerDirectory, "WorkerKit.wasm")),
    }, "WorkerKit.wasm", { mainModule: "driver.mjs", kvNamespaces: { KV: "workerkit-e2e-kv" } });
  });

  after(async () => {
    await server?.stop();
  });

  async function deliver(to) {
    const url = `${server.baseURL}/deliver?from=alice@example.org&to=${encodeURIComponent(to)}`;
    const response = await fetch(url, { method: "POST", body: raw });
    assert.equal(response.status, 200, server.output.join(""));
    return response.json();
  }

  test("@Event(.email) forwards with a header computed from the raw message", async () => {
    const { calls, threw } = await deliver("someone@example.com");
    assert.equal(threw, undefined, server.output.join(""));
    assert.deepEqual(calls, [{ forward: "inbox@example.com", headers: { "x-swift-raw-size": String(new TextEncoder().encode(raw).length) } }]);
  });

  test("ForwardableEmailMessage.setReject rejects", async () => {
    const { calls } = await deliver("blocked@example.com");
    assert.deepEqual(calls, [{ setReject: "550 5.7.1 blocked@example.com does not accept mail" }]);
  });

  test("ForwardableEmailMessage.reply sends an EmailMessage built from Swift", async () => {
    const { calls } = await deliver("echo@example.com");
    assert.equal(calls.length, 1);
    const { reply } = calls[0];
    assert.equal(reply.from, "echo@example.com");
    assert.equal(reply.to, "alice@example.org");
    assert.match(reply.raw, /^From: echo@example\.com\r\nTo: alice@example\.org\r\nSubject: Re: Hello\r\nIn-Reply-To: <hello@example\.org>\r\n/);
  });

  test("SendEmail.send passes an EmailMessage to the binding", async () => {
    const response = await fetch(`${server.baseURL}/send`, { method: "POST", body: raw });
    const result = await response.json();
    assert.equal(result.status, 200, result.body);
    assert.deepEqual(result.sent, [{ from: "swift@example.com", to: "me@example.com", raw }]);
  });
});
