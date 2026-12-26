---
"@mokei/http-client": patch
"@mokei/http-server": patch
---

The HTTP transport checks the shape of each message that it receives. An answer that is not the reply to its request fails that request with a fixed message, and later requests go on. A stream skips events that are not messages; if it had such an event and ends without a reply, its request fails. An answer with status 200 and another content type fails its request too. A connection that is lost while an answer is read is reported as a network failure.

The HTTP handler answers 400 `Invalid message` to a body that is not a JSON object, to a request whose ID is not a string or a number, and to `initialize` without an ID. A body nested more than 128 levels deep gets 400 `Invalid JSON`.
