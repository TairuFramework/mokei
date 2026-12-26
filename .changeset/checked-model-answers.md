---
"@mokei/model-provider": patch
"@mokei/anthropic-provider": patch
"@mokei/openai-provider": patch
"@mokei/ollama-provider": patch
"@mokei/llama-provider": patch
"@mokei/session": patch
---

The Anthropic, OpenAI and Ollama clients check the answers and stream events that they receive. Unknown fields, event types and values are accepted, and so are optional fields that are missing or `null`. An answer that does not fit rejects with a `ProviderError` of kind `unknown` that is not retryable and holds nothing from the answer.

- A stream event that is cut or has another shape fails the stream, so an answer with a gap does not look complete. Text in a stream that is not a JSON object is skipped.
- Message content of an OpenAI compatible server that is a list of parts is reported as an `unsupported` part, and tool arguments that such a server sends as an object are turned into JSON text.
- `AnthropicProvider.listModels` stops at a page that has no `last_id`.
- Tool arguments from an earlier turn that are not a JSON object become `{}` in the next request of the Anthropic provider. In the Llama provider this applies to arguments that are not JSON.
- `Session.executeToolCall` throws `Tool call arguments are not valid JSON` or `Tool call arguments must be a JSON object`, without the arguments in the message. Arguments that are `null` count as no arguments.
- The error of `tryParseJSON` does not contain the text.
- `@mokei/model-provider` exports `checkAnswer`, `readStreamItem`, `isStreamItemText` and `invalidAnswerError` for providers.
