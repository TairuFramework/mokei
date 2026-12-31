# mokei

## 0.17.3

### Patch Changes

- Move to the current Enkaku, Hozon, Kokuin, Sozai, Teikyo and Tejika releases, so that an installation has only one copy of each.

## 0.17.2

### Patch Changes

- The keychain store and the JSON file store throw `StoredValueUnreadableError` for a value that cannot be read, and keep it until it is set or deleted. The error names the keychain service or the file and how to repair it, not the content. The JSON file store does not write to a file that is not a JSON object. Both stores take an optional `check`, and the OAuth token stores use it for the tokens. The client credentials grant replaces an entry that cannot be read, because it needs no user.

  `mokei auth list` shows such a sign-in as unreadable, and `mokei auth logout` deletes it without revocation.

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
  - @mokei/app-node@0.17.0
  - @mokei/context-client@0.17.0
  - @mokei/context-server-node@0.17.0
  - @mokei/extension-events-client@0.17.0
  - @mokei/flow-client@0.17.0
  - @mokei/flow-host-node@0.17.0
  - @mokei/host@0.17.0
  - @mokei/host-desktop@0.17.0
  - @mokei/host-monitor@0.17.0
  - @mokei/host-node@0.17.0
  - @mokei/host-protocol@0.17.0
  - @mokei/http-client@0.17.0
  - @mokei/session@0.17.0
  - @mokei/session-node@0.17.0

## 0.16.4

### Patch Changes

- Recover chat submission after agent creation fails and abort active turns on unmount. Scope cached model lists to their provider and ignore stale model responses after provider changes or unmount.

- Chat and prompt UI state moves to named reducers. A pending prompt continues directly from model selection, pending tool approvals settle when the turn ends or aborts, a failed chat build sets the exit code, and an empty prompt form completes without rendering.

- Move to kokuin 0.9 and the matching Enkaku, Teikyo and Tejika releases. Classical X25519 agreement identities are no longer supported - use X-Wing.

## 0.16.3

### Patch Changes

- Add the Events MCP extension (`io.modelcontextprotocol/events`, `2026-07-28`) as the `@mokei/extension-events-server` and `@mokei/extension-events-client` packages, and the `mokei events list` and `mokei events watch` CLI commands. `@mokei/context-protocol` exports the Events schemas, error codes and the `EVENTS` registry entry, wired into the `2026-07-28` revision. `@mokei/context-server` lets extensions declare uncached methods, streaming methods (with Web Streams backpressure) and `subscriptions/listen` filter keys. `@mokei/http-server` serves streaming extension methods as held exchanges on stateless `2026-07-28` requests. `@mokei/context-client` adds hooks for extension streams and listen filter keys, and `ContextClient.closedSignal`, aborted once the transport closed. `@mokei/context-rpc` exports `toRPCError`, shared by `errorResponse`. `@mokei/extension-events-server` exports `createEventCatalog` (its `events` source fires `listChanged` and `removed`), `createMemoryEventStore` and `eventsServerExtension`, serving `events/list`, `events/poll` and `events/stream`; an `EventStore` may implement `purge` so a removed event type's retained events are dropped. `@mokei/extension-events-client` exports `createEventsClient` with `listEvents`, `listAllEvents`, `poll`, `stream`, a resilient `watch` (ended with an `EventsWatchError` once the client's `closedSignal` aborts or after `maxAttempts` consecutive failures, default 100) and `onListChanged`. `@mokei/host` `createHostedContext` and `@mokei/host-node` `spawnHostedContext` take an `extensions` option, forwarded to the `ContextClient`. `mokei events list|watch` spawns a stdio server and prints JSON lines; `watch` takes `--max-attempts`.

  Inbound requests that fail the wire schema are now answered with JSON-RPC 2.0's staged codes instead of a blanket `INVALID_REQUEST` (-32600): a method the resolved revision does not serve (unknown, another revision's, or a `2025-11-25` request for `events/*` or `skills/*`) is `METHOD_NOT_FOUND` (-32601), and a served method whose message fails its schema is `INVALID_PARAMS` (-32602). Only a malformed JSON-RPC envelope stays `INVALID_REQUEST`. Peers that matched -32600 for these cases now see -32601 or -32602. `@mokei/context-rpc` adds the `assertMethodServed` hook to `RPCParams`; `ContextServer` and `ContextClient` supply it.

- Name types explicitly instead of deriving them with `ReturnType`, `Awaited<ReturnType<...>>` or `Parameters`. Type-only, no runtime change. New exported types: `MokeiDatabase` and `MokeiDatabaseParams` (`@mokei/app-node`, with `MokeiTelemetry` and `MokeiTelemetryParams`), `DecisionFlowServer`, `ToolCallParams` and `ToolApprovalResult` (`@mokei/decision-flow-server`), `StoredTrace` (`@mokei/flow-host`, the `TraceStore.getTrace` result), `FlowDirsResult`, `MonitorAttachment` and `MonitorConnection` (`@mokei/flow-host-node`), and `RequestedSchema` (`@mokei/host-desktop`).

- Add the OAuth client credentials extension (`io.modelcontextprotocol/oauth-client-credentials`). `@mokei/http-client` exports `createClientCredentialsMiddleware`, which runs the client credentials grant with a signed `private_key_jwt` assertion, plus `createWebCryptoAssertionSigner` and the `ClientAssertionSigner` type. `createHTTPClient` and the host's `addHTTPContext` accept `clientCredentials` to build the middleware and declare the extension; combining it with `fetchMiddleware` throws. `ContextClient` and `ContextServer` take `oauthClientCredentials: true` to declare or advertise it, on both protocol revisions. Client assertions are built by `createClientAssertion` from `@kokuin/oauth`, which requires `@kokuin/oauth` 0.7.7 or later.

## 0.16.2

## 0.16.1

### Patch Changes

- Reconnect lost contexts. `reconnect: true | ReconnectOptions` on `addLocalContext`, `addHTTPContext`, `addDirectContext` and the session equivalents rebuilds a context after a transport loss, with backoff, a call gate (`ContextUnavailableError`, whose `cause` is the terminal `ReconnectExhaustedError` or `AuthRequiredError`), `context:reconnecting`, `context:reconnected`, `context:failed`, `context:removed` and `resource:subscription-lost` events, and restoration of resource subscriptions. Stdio contexts accept `respawn` to change spawn params per loss. `HTTPTransport` emits connection events and `dispose({ terminateSession })`, an interrupted task rejects with `TaskInterruptedError`, and the CLI chat shows reconnect notices. Reconnect is off by default; HTTP and direct contexts now emit `context:added`.

## 0.16.0

### Minor Changes

- OS keychain token store and `mokei auth`. `@mokei/host-node` adds `createKeychainStore<V>`, a `KeyValueStore` in the OS keychain through `@napi-rs/keyring` (loaded on first use; a `KeychainBackend` can be injected), and `createKeychainTokenStore()` for OAuth tokens under the `mokei-oauth` service. The keychain has no locking, so writes hold a lock file in mokei's state directory. The JSON file store and the keychain store now both lock with `@sozai/lock`, replacing mokei's own heartbeat lock. A holder whose process is provably alive is never taken over, and `staleLockMs` (default now 60000) applies only when the holder's liveness cannot be proven. An older mokei sharing a tokens file may still take over a lock this version holds for more than its 10-second heartbeat window. A missing or inaccessible keychain fails with `KeychainUnavailableError`. `createNodeOAuthMiddleware` takes `keychain`, mutually exclusive with `tokensPath`, and the CLI's `/context add-http` takes `--oauth-keychain`. Persistence stays opt-in. `@mokei/http-client` adds `revokeTokens` (RFC 7009: refresh token first, then access token; `unsupported_token_type` is skipped) and exports `canonicalResource`. AS metadata now reads `revocation_endpoint`, and an empty OAuth response body parses as `{}`. New CLI commands: `mokei auth list` shows stored sign-ins (never tokens), and `mokei auth logout <resource>` revokes, then deletes, every sign-in for a resource. It deletes even when revocation fails, exiting `1`. Both take `--keychain` or `--tokens <path>`, and logout also takes `--client-id` and `--no-revoke`.

- Move to enkaku 0.23, kokuin 0.7, `@teikyo/oauth` 0.3 and `@hozon/adapter` 0.3. A host must use the same lines. Kokuin 0.7 signing takes `identity.signToken({ payload })`.

- Typed provider errors and chat retry. Providers now report failures as a `ProviderError` (from `@mokei/model-provider`) with a `kind` (`rate_limit`, `overloaded`, `server`, `network`, `timeout`, `auth`, `invalid_request`, `context_length` or `unknown`), `retryable`, `status`, `code` and `retryAfterMs` from `Retry-After`. **Behaviour change:** OpenAI, Anthropic and Ollama requests reject with a `ProviderError` instead of ky's `HTTPError`, `NetworkError` or `TimeoutError`, which stays available as `cause`; code that matched on the ky error types must switch. Llama's request errors are `invalid_request` `ProviderError`s. In-stream errors surface as `error` parts carrying a `ProviderError`: Anthropic's `error` event (previously a plain `Error`), and the OpenAI `{ "error": … }` SSE payload and the Ollama `{ "error": "…" }` line, which previously failed with a `TypeError`. A connection reset mid-stream is a `network` error. Embeddings and model listing retry in the HTTP client (POST included for embeddings), honouring `Retry-After`; Anthropic's `listModels` now honours its `signal`. New exports: `ProviderError`, `isRetryableProviderError`, `toProviderError`, `providerErrorFromResponse`, `parseRetryAfter`, `mapStreamErrors`, `retryStreamChat`, `retryDelay`, `DEFAULT_RETRY_POLICY` and their types, and each provider's `errors` helpers. `Session` retries a chat request that fails with a retryable error before producing any output: 2 retries by default, with exponential backoff and full jitter, honouring `Retry-After`, capped at 30 seconds. `SessionParams.retry`, and `retry` on `chat()` and `streamChatTurn()` (`false` disables), set the policy; `onRetry` and the session's `provider-retry` event report each retry. Retries are recorded as `mokei.retry` events on the one inference span, and a final `ProviderError` sets `error.type` to its kind on the inference and agent spans. `AgentSession` takes a `retry` option and yields a `retry` event, so a rate limit or overload no longer ends a run. `traceStreamChat`'s `start` receives a `recordRetry` hook. The `mokei` chat shows retries and explains provider failures by kind.

### Patch Changes

- The chat tool-call status no longer shows a negative running time (`running -1s`) right after a call starts.

- Flow service startup failures keep their cause. `@mokei/decision-flow-server` throws `RegisteredFlowError` (flow ID and checker issues) for rejected registered flows, re-exported from `@mokei/flow-host`. `@mokei/flow-host-node` throws `FlowFileError` for unreadable or malformed flow files, logs the failing startup stage, flow file and full error, and reports `FlowFileError` and `FlowDefinitionError` statuses with the file path and sanitized issue codes. `mokei daemon start` and the monitor banner show the failing file and issues.

- Updated dependencies:
  - @mokei/anthropic-provider@0.16.0
  - @mokei/app-node@0.16.0
  - @mokei/context-client@0.16.0
  - @mokei/context-protocol@0.16.0
  - @mokei/context-server-node@0.16.0
  - @mokei/flow-client@0.16.0
  - @mokei/flow-host-node@0.16.0
  - @mokei/host@0.16.0
  - @mokei/host-desktop@0.16.0
  - @mokei/host-monitor@0.16.0
  - @mokei/host-node@0.16.0
  - @mokei/host-protocol@0.16.0
  - @mokei/http-client@0.16.0
  - @mokei/llama-provider@0.16.0
  - @mokei/model-provider@0.16.0
  - @mokei/ollama-provider@0.16.0
  - @mokei/openai-provider@0.16.0
  - @mokei/session@0.16.0
  - @mokei/session-node@0.16.0

## 0.15.0

### Minor Changes

- Add durable flows. New packages: `@mokei/flow-host` (portable runtime with approval queue, input inbox, recovery), `@mokei/flow-host-node` (SQLite stores, retention), `@mokei/flow-client` (`FlowControl`, flow MCP server), `@mokei/app-node` (`mokei.json`, single `mokei.db`, telemetry), `@mokei/host-desktop` (native dialogs and notifications; `alerter` on macOS, `zenity` on Linux) and `@mokei/host-monitor` (browser run and inbox monitor). The daemon runs one flow service with live events and startup recovery. CLI gains `mokei daemon`, `flows`, `runs` and `inbox`. Unified traces cover flow runs, MCP requests and contexts, with persistence and monitor history.

  Breaking: `serveHostDaemon` takes a typed `EventEmitter<HostEvents>` from `@sozai/event`. `subscriptions` moves from `ServerParams` to `ServerConfig`.

- Align telemetry with the OpenTelemetry GenAI and MCP semantic conventions: `chat`, `invoke_agent` and `execute_tool` spans, MCP and GenAI metrics, OTLP metrics export, `tracing.parentFrom`, opt-in content capture. Breaking: span names (`mcp.<method>` → `<method> [target]`, `flow.run` → `invoke_workflow {flowID}`, `decision.predict` → `predict {model}`) and attributes (`run.id` → `mokei.run.id`, `flow.id` → `mokei.flow.id`, `mcp.transport` → `network.transport`, `system_one.*` → `gen_ai.*` or `mokei.system_one.*`). Stored traces are not migrated.

- Breaking: error classes and positional constructors take a single params object (`new TokenVerificationError({ code, message })`, `ProxyHost({ client })`) with read-only getters and exported `<ClassName>Params` types. `ContextHost` drops `_contexts`, `_localTools`, `_events`, `_dispose`; use `contexts`, `localTools`, `events` and `ContextHostParams.dispose`. `initializeTimeout` → `setupTimeout`. Flow-host drops `TERMINAL_STATES`; use `isTerminalRunState` from flow-client.

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.

### Patch Changes

- Updated dependencies:
  - @mokei/anthropic-provider@0.15.0
  - @mokei/app-node@0.15.0
  - @mokei/context-client@0.15.0
  - @mokei/context-protocol@0.15.0
  - @mokei/context-server-node@0.15.0
  - @mokei/flow-client@0.15.0
  - @mokei/flow-host-node@0.15.0
  - @mokei/host@0.15.0
  - @mokei/host-desktop@0.15.0
  - @mokei/host-monitor@0.15.0
  - @mokei/host-node@0.15.0
  - @mokei/host-protocol@0.15.0
  - @mokei/llama-provider@0.15.0
  - @mokei/model-provider@0.15.0
  - @mokei/ollama-provider@0.15.0
  - @mokei/openai-provider@0.15.0
  - @mokei/session@0.15.0
  - @mokei/session-node@0.15.0
