import JavaScriptEventLoop
import JavaScriptKit

/// The entry points that `@Event` expansions call.
public enum WorkersRuntime {
    /// Installs the Swift concurrency executor on the JavaScript event loop
    /// and registers `handler` as `globalThis.__workerKitFetch`, which the
    /// shim calls with the runtime's `request`, `env`, and `ctx`.
    public static func registerFetch(
        _ handler: @escaping @Sendable (Request, Env, Context) async throws -> Response
    ) {
        JavaScriptEventLoop.installGlobalExecutor()

        let fetch = JSClosure { arguments in
            guard let requestObject = arguments.first?.object else {
                return JSPromise.reject("fetch was called without a Request").jsValue
            }
            let request = Request(requestObject)
            let env = Env(arguments.count > 1 ? arguments[1].object ?? JSObject() : JSObject())
            let context = Context(arguments.count > 2 ? arguments[2].object : nil)

            return JSPromise.async { () async throws(JSException) -> JSValue in
                do {
                    return try await handler(request, env, context).jsValue
                } catch {
                    // The runtime can only forward to the origin if it sees
                    // the exception.
                    if context.passThroughRequested {
                        throw (error as? JSException) ?? JSException(message: "\(error)")
                    }
                    _ = JSObject.global.console.object!.error!("Swift worker threw:", "\(error)")
                    return Response.error("Internal Server Error", 500).jsValue
                }
            }.jsValue
        }
        JSObject.global.__workerKitFetch = .object(fetch)
    }

    /// Installs the Swift concurrency executor on the JavaScript event loop
    /// and registers `handler` as `globalThis.__workerKitEmail`, which the
    /// shim calls with the runtime's `message`, `env`, and `ctx` for each
    /// email Email Routing delivers.
    ///
    /// A thrown error is logged and rethrown to the runtime, which reports
    /// the delivery as failed.
    public static func registerEmail(
        _ handler: @escaping @Sendable (ForwardableEmailMessage, Env, Context) async throws -> Void
    ) {
        JavaScriptEventLoop.installGlobalExecutor()

        let email = JSClosure { arguments in
            guard let messageObject = arguments.first?.object else {
                return JSPromise.reject("email was called without a message").jsValue
            }
            let message = ForwardableEmailMessage(messageObject)
            let env = Env(arguments.count > 1 ? arguments[1].object ?? JSObject() : JSObject())
            let context = Context(arguments.count > 2 ? arguments[2].object : nil)

            return JSPromise.async { () async throws(JSException) -> JSValue in
                do {
                    try await handler(message, env, context)
                    return .undefined
                } catch {
                    _ = JSObject.global.console.object!.error!("Swift email handler threw:", "\(error)")
                    throw (error as? JSException) ?? JSException(message: "\(error)")
                }
            }.jsValue
        }
        JSObject.global.__workerKitEmail = .object(email)
    }

    /// An `@RPC` method: calls it on an instance with the JavaScript
    /// arguments and returns its result as a JavaScript value.
    public typealias RPCMethod<Object> = (Object, [JSValue]) async throws -> JSValue

    /// Registers Durable Object class `name` in
    /// `globalThis.__workerKitDurableObjects`. For each object the runtime
    /// creates, the shim calls the registered factory with `ctx` and `env`; it
    /// creates a `T` and returns the `fetch`, `alarm` and `rpc` entry points
    /// the generated JavaScript class forwards to.
    public static func registerDurableObject<T: DurableObject>(
        _ type: T.Type,
        name: String,
        rpc methods: [String: RPCMethod<T>]
    ) {
        JavaScriptEventLoop.installGlobalExecutor()

        let factory = JSClosure { arguments in
            // The runtime calls an object from one thread, so the instance is
            // only ever used where it was created.
            nonisolated(unsafe) let object = T(
                state: DurableObjectState(arguments[0].object!),
                env: Env(arguments.count > 1 ? arguments[1].object ?? JSObject() : JSObject())
            )
            nonisolated(unsafe) let rpcMethods = methods

            let entryPoints = JSObject()
            entryPoints["fetch"] = .object(JSClosure { arguments in
                let request = Request(arguments[0].object!)
                return JSPromise.async { () async throws(JSException) -> JSValue in
                    do {
                        return try await object.fetch(request).jsValue
                    } catch {
                        throw (error as? JSException) ?? JSException(message: "\(error)")
                    }
                }.jsValue
            })
            entryPoints["alarm"] = .object(JSClosure { _ in
                JSPromise.async { () async throws(JSException) -> JSValue in
                    do {
                        try await object.alarm()
                        return .undefined
                    } catch {
                        throw (error as? JSException) ?? JSException(message: "\(error)")
                    }
                }.jsValue
            })
            entryPoints["webSocketMessage"] = .object(JSClosure { arguments in
                let ws = WebSocket(arguments[0].object!)
                let message = WebSocketMessage(arguments[1])
                return JSPromise.async { () async throws(JSException) -> JSValue in
                    do {
                        try await object.webSocketMessage(ws, message)
                        return .undefined
                    } catch {
                        throw (error as? JSException) ?? JSException(message: "\(error)")
                    }
                }.jsValue
            })
            entryPoints["webSocketClose"] = .object(JSClosure { arguments in
                let ws = WebSocket(arguments[0].object!)
                let code = Int(arguments.count > 1 ? arguments[1].number ?? 1000 : 1000)
                let reason = arguments.count > 2 ? arguments[2].string ?? "" : ""
                let wasClean = arguments.count > 3 ? arguments[3].boolean ?? false : false
                return JSPromise.async { () async throws(JSException) -> JSValue in
                    do {
                        try await object.webSocketClose(ws, code: code, reason: reason, wasClean: wasClean)
                        return .undefined
                    } catch {
                        throw (error as? JSException) ?? JSException(message: "\(error)")
                    }
                }.jsValue
            })
            entryPoints["webSocketError"] = .object(JSClosure { arguments in
                let ws = WebSocket(arguments[0].object!)
                let error = JSException(message: arguments.count > 1 ? "\(arguments[1])" : "WebSocket error")
                return JSPromise.async { () async throws(JSException) -> JSValue in
                    do {
                        try await object.webSocketError(ws, error)
                        return .undefined
                    } catch {
                        throw (error as? JSException) ?? JSException(message: "\(error)")
                    }
                }.jsValue
            })
            entryPoints["rpc"] = .object(JSClosure { arguments in
                let method = arguments[0].string ?? ""
                let rpcArguments = arguments.count > 1 ? JSArray(arguments[1].object!)?.map { $0 } ?? [] : []
                return JSPromise.async { () async throws(JSException) -> JSValue in
                    guard let call = rpcMethods[method] else {
                        throw JSException(message: "\(name) has no RPC method \(method)")
                    }
                    do {
                        return try await call(object, rpcArguments)
                    } catch {
                        throw (error as? JSException) ?? JSException(message: "\(error)")
                    }
                }.jsValue
            })
            return .object(entryPoints)
        }

        if JSObject.global.__workerKitDurableObjects.isUndefined {
            JSObject.global.__workerKitDurableObjects = .object(JSObject())
        }
        JSObject.global.__workerKitDurableObjects.object![name] = .object(factory)
    }

    /// Registers the top-level `@RPC` function `name` in
    /// `globalThis.__workerKitRPC`, from where the worker's default
    /// `WorkerEntrypoint` class calls it with the JavaScript arguments.
    public static func registerRPC(name: String, _ function: @escaping @Sendable ([JSValue]) async throws -> JSValue) {
        JavaScriptEventLoop.installGlobalExecutor()

        let entryPoint = JSClosure { arguments in
            let rpcArguments = arguments.first.flatMap { $0.object }.flatMap(JSArray.init).map { Array($0) } ?? []
            return JSPromise.async { () async throws(JSException) -> JSValue in
                do {
                    return try await function(rpcArguments)
                } catch {
                    throw (error as? JSException) ?? JSException(message: "\(error)")
                }
            }.jsValue
        }

        if JSObject.global.__workerKitRPC.isUndefined {
            JSObject.global.__workerKitRPC = .object(JSObject())
        }
        JSObject.global.__workerKitRPC.object![name] = .object(entryPoint)
    }

    /// Converts argument `index` of an `@RPC` call to `T`.
    public static func rpcArgument<T: ConstructibleFromJSValue>(
        _ arguments: [JSValue],
        _ index: Int,
        as type: T.Type = T.self
    ) throws(JSException) -> T {
        let value = index < arguments.count ? arguments[index] : .undefined
        guard let argument = T.construct(from: value) else {
            throw JSException(message: "RPC argument \(index + 1) is \(value), not a \(T.self)")
        }
        return argument
    }
}
