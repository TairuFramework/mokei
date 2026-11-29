---
"@mokei/http-client": patch
"@mokei/model-provider": patch
"@mokei/system-one-client": patch
---

Use `@sozai/http-util` for loopback-host checks and `Retry-After` parsing. The OAuth loopback check now accepts the whole `127.0.0.0/8` range and any IPv6 loopback spelling. A `Retry-After` delay must be whole seconds, and an HTTP date must start with a weekday.
