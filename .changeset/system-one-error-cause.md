---
"@mokei/system-one-client": patch
---

The `cause` of request errors is now a plain error with the name, message, status, status text,
URL and code when available. It no longer holds ky's error with the request and response, so
`cause instanceof HTTPError` no longer matches.
An API key that is not a valid header value now gives a fixed error message.
