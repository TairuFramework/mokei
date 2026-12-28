---
"@mokei/http-client": patch
"@mokei/host": patch
---

When a server refuses the notification stream with HTTP 400, 401 or 403, the client reports `stream-refused` and the host keeps the session open. An `AuthRequiredError` counts as 401. A successful non-handshake POST retries the stream, at most once every 30 seconds even if it opens briefly. Opening the stream allows another refusal event. A new handshake resets both limits and replaces the stream after `notifications/initialized`.
