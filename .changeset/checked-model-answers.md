---
"@mokei/model-provider": patch
"@mokei/anthropic-provider": patch
"@mokei/openai-provider": patch
"@mokei/ollama-provider": patch
"@mokei/llama-provider": patch
"@mokei/session": patch
---

The Anthropic, OpenAI and Ollama clients check the answers and stream events that they receive. Unknown fields, event types and values are accepted, and so are optional fields that are missing or `null`. An answer that does not fit rejects with a `ProviderError` of kind `unknown` that is not retryable and holds nothing from the answer.

- A stream event that is cut or has another shape fails the stream, also when the body ends inside the event. A complete last event is read even if no blank line follows it. Text in a stream that is not a JSON object is skipped. A stream that ends after a whole event counts as complete, with or without a finish reason.
- The OpenAI client reports the error that a service sends in an answer with status 200, with the message of the service. A list of models that is `null` is empty, and a chunk ID or model that is not text is ignored.
- Message content of an OpenAI compatible server that is a list of parts is reported as an `unsupported` part, and tool arguments that such a server sends as an object are turned into JSON text.
- `AnthropicProvider.listModels` stops at a page that has no `last_id`.
- Tool arguments from an earlier turn that are not a JSON object become `{}` in the next request of the Anthropic provider. In the Llama provider this applies to arguments that are not JSON.
- `Session.executeToolCall` throws `Tool call arguments are not valid JSON` or `Tool call arguments must be a JSON object`, without the arguments in the message. Arguments that are blank or `null` count as no arguments.
- The error of `tryParseJSON` does not contain the text.
- `@mokei/model-provider` exports `checkAnswer`, `readStreamItem`, `isStreamItemText`, `completeEventStream` and `invalidAnswerError` for providers.
