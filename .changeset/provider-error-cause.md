---
"@mokei/anthropic-provider": patch
"@mokei/model-provider": patch
"@mokei/ollama-provider": patch
"@mokei/openai-provider": patch
---

The `cause` of a `ProviderError` from a failed request is now a plain error. It no longer holds
ky's error. Connection failure messages no longer include the URL query string. Errors read
from a payload have no `cause`. Anthropic's `streamEventError` now takes one argument.
A failed request whose error is not a `ProviderError` may now reject with a plain `Error` copy.
