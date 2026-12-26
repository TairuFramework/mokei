---
"@mokei/system-one-client": patch
---

`HTTPSystemOneBackend` checks the answer before it returns it. An answer that is not JSON or has another shape rejects with `SystemOneResponseError` and is not sent again. Before, an answer that was not JSON was a `SystemOneConnectionError`, which a retry policy sent again. The error holds nothing from the answer.
