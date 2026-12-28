---
"@mokei/http-client": patch
"@mokei/host": patch
---

When a server refuses the notification stream with HTTP 400, 401 or 403, the client reports `stream-refused` once and the host keeps the session open. The next successful request tries to restore notifications. If the server keeps refusing, successful requests trigger at most one more attempt every 30 seconds.
