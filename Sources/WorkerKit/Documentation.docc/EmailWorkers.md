# Email

Receive mail from Cloudflare Email Routing with `@Event(.email)`, and send
mail through a `send_email` binding.

## Overview

A top-level function marked `@Event(.email)` handles every message Email
Routing sends to the worker. It receives a ``ForwardableEmailMessage`` and
decides what happens to it: forward it, reply to it, reject it, or read it and
do something else (an error thrown here is logged and rethrown, and the
runtime reports the delivery as failed).

```swift
@Event(.email)
func email(message: ForwardableEmailMessage, env: Env, ctx: Context) async throws {
    if message.to.hasPrefix("noreply@") {
        message.setReject("550 5.1.1 Mailbox unavailable")
        return
    }
    let raw = try await message.raw() // the whole RFC 5322 message
    try await env.r2("MAIL").put("inbox/\(message.headers.get("message-id") ?? "unknown")", raw)
    try await message.forward("me@example.com", headers: [("X-Archived", "yes")])
}
```

- ``ForwardableEmailMessage/from`` and ``ForwardableEmailMessage/to`` are the
  envelope addresses; ``ForwardableEmailMessage/headers`` are the message's
  own header fields.
- ``ForwardableEmailMessage/raw()`` reads the message once and returns the
  same bytes on later calls.
- ``ForwardableEmailMessage/forward(_:headers:)`` needs a verified destination
  address; ``ForwardableEmailMessage/reply(_:)`` needs an ``EmailMessage``
  whose `In-Reply-To` names the original's `Message-ID`.

A worker has both an `@Event(.fetch)` and an `@Event(.email)` function when it
handles both; `worker-build` adds `email` to the default export when the
module has one. Route mail to it in the dashboard (Email Routing → Routing
rules → Send to a Worker).

### Sending

``Env/sendEmail(_:)`` returns a ``SendEmail`` for a `send_email` binding,
which sends an ``EmailMessage``: an envelope plus a raw RFC 5322 message.

```swift
let mime = """
    From: app@example.com\r
    To: me@example.com\r
    Subject: Hello\r
    Message-ID: <hello-1@example.com>\r
    \r
    Sent from Swift.\r

    """
try await env.sendEmail("EMAIL").send(EmailMessage(from: "app@example.com", to: "me@example.com", raw: mime))
```

```jsonc
"send_email": [{ "name": "EMAIL" }]
```

The runtime's `EmailMessage` comes from the `cloudflare:email` module, which
the shim imports the first time one is made, so a worker that never sends
mail runs on hosts without that module (such as plain workerd).

## Topics

### Receiving

- ``ForwardableEmailMessage``

### Sending

- ``EmailMessage``
- ``SendEmail``
