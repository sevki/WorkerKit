import JavaScriptEventLoop
import JavaScriptKit

/// A message Email Routing delivered to the worker: the runtime's own
/// `ForwardableEmailMessage`, passed to the `@Event(.email)` handler.
///
///     @Event(.email)
///     func email(message: ForwardableEmailMessage, env: Env, ctx: Context) async throws {
///         if message.to.hasPrefix("noreply@") {
///             message.setReject("550 5.1.1 Mailbox unavailable")
///             return
///         }
///         try await message.forward("inbox@example.com")
///     }
public final class ForwardableEmailMessage: @unchecked Sendable {
    /// The underlying JavaScript `ForwardableEmailMessage`.
    public let jsObject: JSObject

    private var rawBytes: [UInt8]?

    /// Wraps the runtime's message object. `@Event(.email)` constructs this
    /// for you.
    public init(_ jsObject: JSObject) {
        self.jsObject = jsObject
    }

    /// The envelope sender (`MAIL FROM`).
    public var from: String {
        jsObject.from.string ?? ""
    }

    /// The envelope recipient (`RCPT TO`): the address the message was
    /// routed to, which need not appear in its `To` header.
    public var to: String {
        jsObject.to.string ?? ""
    }

    /// The message's header fields.
    public var headers: Headers {
        Headers(jsObject.headers.object!)
    }

    /// The size of the raw message in bytes.
    public var rawSize: Int {
        Int(jsObject.rawSize.number ?? 0)
    }

    /// The whole message (RFC 5322 headers and body) as bytes. The runtime
    /// offers the message as a stream that can be read once; this reads it
    /// on the first call and returns the same bytes afterwards.
    public func raw() async throws -> [UInt8] {
        if let rawBytes {
            return rawBytes
        }
        let response = JSObject.global.Response.object!.new(jsObject.raw)
        let buffer = try await awaitValue(response.arrayBuffer!())
        let bytes = JSTypedArray<UInt8>(unsafelyWrapping: JSObject.global.Uint8Array.object!.new(buffer))
            .withUnsafeBytes { Array($0) }
        rawBytes = bytes
        return bytes
    }

    /// Rejects the message with `reason`, which the sending server receives
    /// as a permanent SMTP failure.
    public func setReject(_ reason: String) {
        _ = callMethod(jsObject, "setReject", [reason])
    }

    /// Forwards the message to `recipient`, which must be a verified
    /// destination address of the account, adding `headers` (only `X-`
    /// headers are allowed).
    public func forward(_ recipient: String, headers: [(name: String, value: String)] = []) async throws {
        if headers.isEmpty {
            _ = try await awaitValue(callMethod(jsObject, "forward", [recipient]))
        } else {
            let jsHeaders = JSObject.global.Headers.object!.new()
            for (name, value) in headers {
                _ = jsHeaders.append!(name, value)
            }
            _ = try await awaitValue(callMethod(jsObject, "forward", [recipient, jsHeaders]))
        }
    }

    /// Replies to the sender with `message`, whose `In-Reply-To` header must
    /// name this message's `Message-ID`.
    public func reply(_ message: EmailMessage) async throws {
        _ = try await awaitValue(callMethod(jsObject, "reply", [try await message.makeJSObject()]))
    }
}

/// Calls `object[method](...arguments)` through `Reflect.apply`, as
/// `RPCStub` does. JavaScriptKit calls a function with
/// `function.apply(this, arguments)`, but the runtime's email objects and
/// `send_email` bindings may be RPC stubs, on which every property of a
/// method (`apply` included) is itself a remote call.
private func callMethod(_ object: JSObject, _ method: String, _ arguments: [any ConvertibleToJSValue]) -> JSValue {
    let argumentList = JSObject.global.Array.object!.new()
    for argument in arguments {
        _ = argumentList.push!(argument)
    }
    return JSObject.global.Reflect.object!.apply!(object[method], object, argumentList)
}

/// An outgoing message for a `send_email` binding (``SendEmail``) or for
/// ``ForwardableEmailMessage/reply(_:)``: an envelope and a raw RFC 5322
/// message, like the runtime's `EmailMessage` from `cloudflare:email`.
public struct EmailMessage: Sendable {
    /// The envelope sender.
    public var from: String
    /// The envelope recipient.
    public var to: String
    /// The whole message, headers and body, with CRLF line endings.
    public var raw: [UInt8]

    public init(from: String, to: String, raw: [UInt8]) {
        self.from = from
        self.to = to
        self.raw = raw
    }

    public init(from: String, to: String, raw: String) {
        self.init(from: from, to: to, raw: Array(raw.utf8))
    }

    /// The runtime's `EmailMessage`. `cloudflare:email` is imported on first
    /// use, by the shim, so a worker that never sends mail does not need it.
    func makeJSObject() async throws -> JSValue {
        guard let make = JSObject.global.__workerKitEmailMessage.function else {
            throw JSException(message: "globalThis.__workerKitEmailMessage is missing; build with worker-build's shim")
        }
        return try await awaitValue(make(from, to, JSTypedArray<UInt8>(raw).jsValue))
    }
}

/// A `send_email` binding, such as `send_email` in wrangler.jsonc:
///
///     "send_email": [{ "name": "EMAIL" }]
///
///     try await env.sendEmail("EMAIL").send(EmailMessage(from: "app@example.com", to: "me@example.com", raw: mime))
public final class SendEmail: @unchecked Sendable {
    /// The underlying JavaScript binding.
    public let jsObject: JSObject

    public init(_ jsObject: JSObject) {
        self.jsObject = jsObject
    }

    /// Sends `message`.
    public func send(_ message: EmailMessage) async throws {
        _ = try await awaitValue(callMethod(jsObject, "send", [try await message.makeJSObject()]))
    }
}

extension Env {
    /// A `send_email` binding.
    public func sendEmail(_ name: String) -> SendEmail {
        SendEmail(jsObject[name].object!)
    }
}
