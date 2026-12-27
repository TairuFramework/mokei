# @mokei/openai-provider

## 0.16.5

### Patch Changes

- The `cause` of a `ProviderError` from a failed request is now a plain error. It no longer holds
  ky's error. Connection failure messages no longer include the URL query string. Errors read
  from a payload have no `cause`. Anthropic's `streamEventError` now takes one argument.
  A failed request whose error is not a `ProviderError` may now reject with a plain `Error` copy.

## 0.16.4

### Patch Changes

- The Anthropic, OpenAI and Ollama clients check the answers and stream events that they receive. Unknown fields, event types and values are accepted, and so are optional fields that are missing or `null`. An answer that does not fit rejects with a `ProviderError` of kind `unknown` that is not retryable and holds nothing from the answer.

  - A stream event that is cut or has another shape fails the stream, also when the body ends inside the event. A complete last event is read even if no blank line follows it. Text in a stream that is not a JSON object is skipped. A stream that ends after a whole event counts as complete, with or without a finish reason.
  - The OpenAI client reports the error that a service sends in an answer with status 200, with the message of the service. A list of models that is `null` is empty, and a chunk ID or model that is not text is ignored.
  - Message content of an OpenAI compatible server that is a list of parts is reported as an `unsupported` part, and tool arguments that such a server sends as an object are turned into JSON text.
  - `AnthropicProvider.listModels` stops at a page that has no `last_id`.
  - Tool arguments from an earlier turn that are not a JSON object become `{}` in the next request of the Anthropic provider. In the Llama provider this applies to arguments that are not JSON.
  - `Session.executeToolCall` throws `Tool call arguments are not valid JSON` or `Tool call arguments must be a JSON object`, without the arguments in the message. Arguments that are blank or `null` count as no arguments.
  - The error of `tryParseJSON` does not contain the text.
  - `@mokei/model-provider` exports `checkAnswer`, `readStreamItem`, `isStreamItemText`, `completeEventStream` and `invalidAnswerError` for providers.

## 0.16.3

### Patch Changes

- Accept a `fetch` implementation in the OpenAI, Anthropic and Ollama client params, used for every request (for example one that rejects redirects). Defaults to the global fetch.

  `AnthropicClient.listModels()` accepts `afterID` and `limit`, and `AnthropicProvider.listModels()` follows pagination to return every model.

## 0.16.2

## 0.16.1

### Patch Changes

- Send streamed tool calls back with their full arguments. A server that streams a tool call's arguments in several chunks (llama.cpp with LFM3, for one) got only the first chunk back in the next request's history and rejected it; the aggregated call's `raw` now carries the accumulated arguments, and the streamed parts are no longer mutated.

## 0.16.0

### Minor Changes

- Typed provider errors and chat retry. Providers now report failures as a `ProviderError` (from `@mokei/model-provider`) with a `kind` (`rate_limit`, `overloaded`, `server`, `network`, `timeout`, `auth`, `invalid_request`, `context_length` or `unknown`), `retryable`, `status`, `code` and `retryAfterMs` from `Retry-After`. **Behaviour change:** OpenAI, Anthropic and Ollama requests reject with a `ProviderError` instead of ky's `HTTPError`, `NetworkError` or `TimeoutError`, which stays available as `cause`; code that matched on the ky error types must switch. Llama's request errors are `invalid_request` `ProviderError`s. In-stream errors surface as `error` parts carrying a `ProviderError`: Anthropic's `error` event (previously a plain `Error`), and the OpenAI `{ "error": … }` SSE payload and the Ollama `{ "error": "…" }` line, which previously failed with a `TypeError`. A connection reset mid-stream is a `network` error. Embeddings and model listing retry in the HTTP client (POST included for embeddings), honouring `Retry-After`; Anthropic's `listModels` now honours its `signal`. New exports: `ProviderError`, `isRetryableProviderError`, `toProviderError`, `providerErrorFromResponse`, `parseRetryAfter`, `mapStreamErrors`, `retryStreamChat`, `retryDelay`, `DEFAULT_RETRY_POLICY` and their types, and each provider's `errors` helpers. `Session` retries a chat request that fails with a retryable error before producing any output: 2 retries by default, with exponential backoff and full jitter, honouring `Retry-After`, capped at 30 seconds. `SessionParams.retry`, and `retry` on `chat()` and `streamChatTurn()` (`false` disables), set the policy; `onRetry` and the session's `provider-retry` event report each retry. Retries are recorded as `mokei.retry` events on the one inference span, and a final `ProviderError` sets `error.type` to its kind on the inference and agent spans. `AgentSession` takes a `retry` option and yields a `retry` event, so a rate limit or overload no longer ends a run. `traceStreamChat`'s `start` receives a `recordRetry` hook. The `mokei` chat shows retries and explains provider failures by kind.

### Patch Changes

- Updated dependencies:
  - @mokei/context-protocol@0.16.0
  - @mokei/model-provider@0.16.0

## 0.15.0

### Minor Changes

- Align telemetry with the OpenTelemetry GenAI and MCP semantic conventions: `chat`, `invoke_agent` and `execute_tool` spans, MCP and GenAI metrics, OTLP metrics export, `tracing.parentFrom`, opt-in content capture. Breaking: span names (`mcp.<method>` → `<method> [target]`, `flow.run` → `invoke_workflow {flowID}`, `decision.predict` → `predict {model}`) and attributes (`run.id` → `mokei.run.id`, `flow.id` → `mokei.flow.id`, `mcp.transport` → `network.transport`, `system_one.*` → `gen_ai.*` or `mokei.system_one.*`). Stored traces are not migrated.

### Patch Changes

- Updated dependencies:
  - @mokei/context-protocol@0.15.0
  - @mokei/model-provider@0.15.0
