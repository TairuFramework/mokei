# @mokei/session

## 0.17.3

### Patch Changes

- Functions with four or more positional parameters now take one params object. The packages export the matching params types. These calls change:

  Before: `endSpanError(span, errorType, message, capture)`

  After: `endSpanError({ span, errorType, message, capture })`

  Before: `createExchangeTracer(getBinding).startIncoming(method, params, id, meta)`

  After: `createExchangeTracer(getBinding).startIncoming({ method, params, id, meta })`

  Before: `requireClientExtension(client, definition, method, options)`

  After: `requireClientExtension({ client, definition, method, ...options })`

  Before: `listPaged(client, method, key, send, listParams)`

  After: `listPaged({ client, method, key, send, listParams })`

  Before: `openStream(client, method, params, options)`

  After: `openStream({ client, method, params, ...options })`

  Before: `rpc._registerStreamExchange(method, params, handlers, options)`

  After: `rpc._registerStreamExchange({ method, params, handlers, ...options })`

  The other packages use the new calls.

## 0.17.2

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

## 0.17.1

### Patch Changes

- Report errors from event listeners. A listener that threw or rejected on a session, context client or context server event could cause an unhandled rejection, which stops a Node.js process by default. The operation that emitted the event now continues.

  Sessions, agent sessions, context clients, context servers, context hosts and the flow host now report these failures to the Mokei logger as warnings, with the event name and the error name. `onError` on `ContextClient` and `ContextServer` does not receive them.

  An asynchronous `onEvent` callback of an agent session or `onError` callback of a context client or server that rejects no longer causes an unhandled rejection. The same applies to the `onError` and `onRetry` callbacks of `SubscriptionDriver` and to `onListChanged` listeners of the Events extension. When a notification handler, an `onRetry` callback or an `onListChanged` listener rejects, `onError` receives the error.

## 0.17.0

### Minor Changes

- Upgrade the daemon and clients together. Daemon errors carry a category in
  `code` and the specific reason in `data.reason`. Use `HostErrors` and
  `HostErrorReason` from `@mokei/host-protocol` for these errors.

  In `@mokei/flow-client`, replace `FLOW_CONTROL_ERROR_CODES` and
  `FlowControlErrorCode` with `FLOW_CONTROL_ERROR_REASONS` and
  `FlowControlErrorReason`. Pass a reason to `isFlowControlError(error, reason?)`.
  `FlowControlError` takes `CodedErrorParams` from `@sozai/error` in place of
  the removed `FlowControlErrorParams`. Use `HostErrors.params(reason, options)`
  for local errors. Flow tool failures keep their text and now return
  `{ code: 'MK05', reason: 'RUN_NOT_FOUND', error }` in `structuredContent`
  for a missing run.

  In `@mokei/flow-host`, the flow error classes extend `CodedError`. Read their
  `code`, `reason` and `data` directly. The package removes `describeFlowHostError`
  and `FlowHostErrorDescription`.

  `waitForRun` resumes following a run across a daemon restart. The monitor
  now explains how to restart a daemon that lacks attachment support.
  If a command cannot start, the first use of the client that `ProxyHost.spawn`
  returns rejects with `CONTEXT_SPAWN_FAILED`, and `mokei proxy` prints the command without its arguments and exits.

  `SessionErrors` and `TaskErrors` identify tool timeouts, cancellations and
  inactive tasks locally. Decision flows and CLI chat use typed checks so
  unrelated errors with similar names or messages keep their own meaning.
  OAuth headers and bodies stay unchanged.

### Patch Changes

- Updated dependencies:
  - @mokei/context-client@0.17.0
  - @mokei/context-rpc@0.17.0
  - @mokei/host@0.17.0

## 0.16.3

### Patch Changes

- Breaking: `ContextClient` no longer declares the Tasks extension by default. Pass `tasks: true` (also accepted by `ContextHost`, `NodeContextHost`, `createHostedContext`, `Session` and `NodeSession`) to receive task results, as the MCP extensions spec requires explicit opt-in. With `tasks: false`, `client.tasks.*`, `waitForTask` and listening with `taskIds` are refused locally with `MethodNotInRevisionError` (its hint names the extension).

  Breaking: `HandlerRequest.clientCapabilities` is now required in `@mokei/context-server`. Code that builds `HandlerRequest` objects by hand must supply it.

  `createFlowHost` and `addDecisionFlow` now require a tasks-enabled session (`tasks: true`) and throw otherwise.

  Extensions are described by a registry in `@mokei/context-protocol` (`EXTENSIONS`, `readExtension`). A peer declaring an extension with an unknown settings `revision` is treated as not supporting it. `ContextClient.getServerExtension()` reads the server's declared extensions. Servers gate extension methods from the registry and advertise extensions per revision: through `initialize` on `2025-11-25` where an extension supports that revision, and through `server/discover` on `2026-07-28`.

- Name types explicitly instead of deriving them with `ReturnType`, `Awaited<ReturnType<...>>` or `Parameters`. Type-only, no runtime change. New exported types: `MokeiDatabase` and `MokeiDatabaseParams` (`@mokei/app-node`, with `MokeiTelemetry` and `MokeiTelemetryParams`), `DecisionFlowServer`, `ToolCallParams` and `ToolApprovalResult` (`@mokei/decision-flow-server`), `StoredTrace` (`@mokei/flow-host`, the `TraceStore.getTrace` result), `FlowDirsResult`, `MonitorAttachment` and `MonitorConnection` (`@mokei/flow-host-node`), and `RequestedSchema` (`@mokei/host-desktop`).

- Add the OAuth client credentials extension (`io.modelcontextprotocol/oauth-client-credentials`). `@mokei/http-client` exports `createClientCredentialsMiddleware`, which runs the client credentials grant with a signed `private_key_jwt` assertion, plus `createWebCryptoAssertionSigner` and the `ClientAssertionSigner` type. `createHTTPClient` and the host's `addHTTPContext` accept `clientCredentials` to build the middleware and declare the extension; combining it with `fetchMiddleware` throws. `ContextClient` and `ContextServer` take `oauthClientCredentials: true` to declare or advertise it, on both protocol revisions. Client assertions are built by `createClientAssertion` from `@kokuin/oauth`, which requires `@kokuin/oauth` 0.7.7 or later.

- Replace hand-kept waiter and listener sets with `@sozai/event` emitters: the context client's task waiter, subscription and per-URI resource listeners, the context server's per-task record listeners, and the agent session's event channel. A throwing listener no longer stops later listeners for the same notification; each error is still reported to `onError` (client) or the caller (server).

## 0.16.2

## 0.16.1

### Patch Changes

- Reconnect lost contexts. `reconnect: true | ReconnectOptions` on `addLocalContext`, `addHTTPContext`, `addDirectContext` and the session equivalents rebuilds a context after a transport loss, with backoff, a call gate (`ContextUnavailableError`, whose `cause` is the terminal `ReconnectExhaustedError` or `AuthRequiredError`), `context:reconnecting`, `context:reconnected`, `context:failed`, `context:removed` and `resource:subscription-lost` events, and restoration of resource subscriptions. Stdio contexts accept `respawn` to change spawn params per loss. `HTTPTransport` emits connection events and `dispose({ terminateSession })`, an interrupted task rejects with `TaskInterruptedError`, and the CLI chat shows reconnect notices. Reconnect is off by default; HTTP and direct contexts now emit `context:added`.

- React Native support and safer HTTP auth: `HTTPTransport`, `addHTTPContext` and `createOAuthMiddleware` take a `@sozai/runtime` `runtime` for `fetch` and random values. An interactive OAuth sign-in no longer runs under the request timeout (new `authorizationTimeout`, default 10 minutes). Credentialed requests never follow redirects. The OAuth client flow runs on `@kokuin/oauth` 0.7.4. New `tracing.payloads: 'never'` keeps content and error message text out of telemetry, and the content-capture environment variable cannot override it.

## 0.16.0

### Minor Changes

- Typed provider errors and chat retry. Providers now report failures as a `ProviderError` (from `@mokei/model-provider`) with a `kind` (`rate_limit`, `overloaded`, `server`, `network`, `timeout`, `auth`, `invalid_request`, `context_length` or `unknown`), `retryable`, `status`, `code` and `retryAfterMs` from `Retry-After`. **Behaviour change:** OpenAI, Anthropic and Ollama requests reject with a `ProviderError` instead of ky's `HTTPError`, `NetworkError` or `TimeoutError`, which stays available as `cause`; code that matched on the ky error types must switch. Llama's request errors are `invalid_request` `ProviderError`s. In-stream errors surface as `error` parts carrying a `ProviderError`: Anthropic's `error` event (previously a plain `Error`), and the OpenAI `{ "error": … }` SSE payload and the Ollama `{ "error": "…" }` line, which previously failed with a `TypeError`. A connection reset mid-stream is a `network` error. Embeddings and model listing retry in the HTTP client (POST included for embeddings), honouring `Retry-After`; Anthropic's `listModels` now honours its `signal`. New exports: `ProviderError`, `isRetryableProviderError`, `toProviderError`, `providerErrorFromResponse`, `parseRetryAfter`, `mapStreamErrors`, `retryStreamChat`, `retryDelay`, `DEFAULT_RETRY_POLICY` and their types, and each provider's `errors` helpers. `Session` retries a chat request that fails with a retryable error before producing any output: 2 retries by default, with exponential backoff and full jitter, honouring `Retry-After`, capped at 30 seconds. `SessionParams.retry`, and `retry` on `chat()` and `streamChatTurn()` (`false` disables), set the policy; `onRetry` and the session's `provider-retry` event report each retry. Retries are recorded as `mokei.retry` events on the one inference span, and a final `ProviderError` sets `error.type` to its kind on the inference and agent spans. `AgentSession` takes a `retry` option and yields a `retry` event, so a rate limit or overload no longer ends a run. `traceStreamChat`'s `start` receives a `recordRetry` hook. The `mokei` chat shows retries and explains provider failures by kind.

### Patch Changes

- Updated dependencies:
  - @mokei/context-client@0.16.0
  - @mokei/context-protocol@0.16.0
  - @mokei/context-rpc@0.16.0
  - @mokei/host@0.16.0
  - @mokei/model-provider@0.16.0

## 0.15.0

### Minor Changes

- Add JSON-authored, resumable System One decision flows (`@mokei/decision-flow`, `@mokei/decision-flow-server`) as MCP task-backed tools: static checking, retries, tracing, input elicitation, recovery, per-run approval grants, and flow references with `list_flows` and an input `decline` edge. `check_flow` reports `tool_invalid_schema` for uncompilable tool schemas. Breaking: `checkFlow` and `createDecisionFlowServer` return promises, `checkFlow` requires a `registry`, `flowPlan` takes a `lookup` argument.

- Align telemetry with the OpenTelemetry GenAI and MCP semantic conventions: `chat`, `invoke_agent` and `execute_tool` spans, MCP and GenAI metrics, OTLP metrics export, `tracing.parentFrom`, opt-in content capture. Breaking: span names (`mcp.<method>` → `<method> [target]`, `flow.run` → `invoke_workflow {flowID}`, `decision.predict` → `predict {model}`) and attributes (`run.id` → `mokei.run.id`, `flow.id` → `mokei.flow.id`, `mcp.transport` → `network.transport`, `system_one.*` → `gen_ai.*` or `mokei.system_one.*`). Stored traces are not migrated.

- Breaking: error classes and positional constructors take a single params object (`new TokenVerificationError({ code, message })`, `ProxyHost({ client })`) with read-only getters and exported `<ClassName>Params` types. `ContextHost` drops `_contexts`, `_localTools`, `_events`, `_dispose`; use `contexts`, `localTools`, `events` and `ContextHostParams.dispose`. `initializeTimeout` → `setupTimeout`. Flow-host drops `TERMINAL_STATES`; use `isTerminalRunState` from flow-client.

- Breaking: stdio `Session.addContext` and the `NodeContextHost`-typed `contextHost` move to `NodeSession` in the new `@mokei/session-node`; `@mokei/session` is portable and React Native safe, and `AgentSession` accepts either. Elicitation works across both MCP revisions with host handlers, context opt-outs, streamed agent events (including `elicitation-complete`) and cancellation. `cancelToolCall(id?)` cancels one call, or all in-flight calls when omitted.

### Patch Changes

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.

- Updated dependencies:
  - @mokei/context-client@0.15.0
  - @mokei/context-protocol@0.15.0
  - @mokei/context-rpc@0.15.0
  - @mokei/host@0.15.0
  - @mokei/model-provider@0.15.0
