# @mokei/context-client

## 0.17.2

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

- Move to the current Enkaku, Hozon, Kokuin, Sozai, Teikyo and Tejika releases, so that an installation has only one copy of each.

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
  - @mokei/context-rpc@0.17.0

## 0.16.3

### Patch Changes

- Breaking: `ContextClient` no longer declares the Tasks extension by default. Pass `tasks: true` (also accepted by `ContextHost`, `NodeContextHost`, `createHostedContext`, `Session` and `NodeSession`) to receive task results, as the MCP extensions spec requires explicit opt-in. With `tasks: false`, `client.tasks.*`, `waitForTask` and listening with `taskIds` are refused locally with `MethodNotInRevisionError` (its hint names the extension).

  Breaking: `HandlerRequest.clientCapabilities` is now required in `@mokei/context-server`. Code that builds `HandlerRequest` objects by hand must supply it.

  `createFlowHost` and `addDecisionFlow` now require a tasks-enabled session (`tasks: true`) and throw otherwise.

  Extensions are described by a registry in `@mokei/context-protocol` (`EXTENSIONS`, `readExtension`). A peer declaring an extension with an unknown settings `revision` is treated as not supporting it. `ContextClient.getServerExtension()` reads the server's declared extensions. Servers gate extension methods from the registry and advertise extensions per revision: through `initialize` on `2025-11-25` where an extension supports that revision, and through `server/discover` on `2026-07-28`.

- Add the Events MCP extension (`io.modelcontextprotocol/events`, `2026-07-28`) as the `@mokei/extension-events-server` and `@mokei/extension-events-client` packages, and the `mokei events list` and `mokei events watch` CLI commands. `@mokei/context-protocol` exports the Events schemas, error codes and the `EVENTS` registry entry, wired into the `2026-07-28` revision. `@mokei/context-server` lets extensions declare uncached methods, streaming methods (with Web Streams backpressure) and `subscriptions/listen` filter keys. `@mokei/http-server` serves streaming extension methods as held exchanges on stateless `2026-07-28` requests. `@mokei/context-client` adds hooks for extension streams and listen filter keys, and `ContextClient.closedSignal`, aborted once the transport closed. `@mokei/context-rpc` exports `toRPCError`, shared by `errorResponse`. `@mokei/extension-events-server` exports `createEventCatalog` (its `events` source fires `listChanged` and `removed`), `createMemoryEventStore` and `eventsServerExtension`, serving `events/list`, `events/poll` and `events/stream`; an `EventStore` may implement `purge` so a removed event type's retained events are dropped. `@mokei/extension-events-client` exports `createEventsClient` with `listEvents`, `listAllEvents`, `poll`, `stream`, a resilient `watch` (ended with an `EventsWatchError` once the client's `closedSignal` aborts or after `maxAttempts` consecutive failures, default 100) and `onListChanged`. `@mokei/host` `createHostedContext` and `@mokei/host-node` `spawnHostedContext` take an `extensions` option, forwarded to the `ContextClient`. `mokei events list|watch` spawns a stdio server and prints JSON lines; `watch` takes `--max-attempts`.

  Inbound requests that fail the wire schema are now answered with JSON-RPC 2.0's staged codes instead of a blanket `INVALID_REQUEST` (-32600): a method the resolved revision does not serve (unknown, another revision's, or a `2025-11-25` request for `events/*` or `skills/*`) is `METHOD_NOT_FOUND` (-32601), and a served method whose message fails its schema is `INVALID_PARAMS` (-32602). Only a malformed JSON-RPC envelope stays `INVALID_REQUEST`. Peers that matched -32600 for these cases now see -32601 or -32602. `@mokei/context-rpc` adds the `assertMethodServed` hook to `RPCParams`; `ContextServer` and `ContextClient` supply it.

- Name types explicitly instead of deriving them with `ReturnType`, `Awaited<ReturnType<...>>` or `Parameters`. Type-only, no runtime change. New exported types: `MokeiDatabase` and `MokeiDatabaseParams` (`@mokei/app-node`, with `MokeiTelemetry` and `MokeiTelemetryParams`), `DecisionFlowServer`, `ToolCallParams` and `ToolApprovalResult` (`@mokei/decision-flow-server`), `StoredTrace` (`@mokei/flow-host`, the `TraceStore.getTrace` result), `FlowDirsResult`, `MonitorAttachment` and `MonitorConnection` (`@mokei/flow-host-node`), and `RequestedSchema` (`@mokei/host-desktop`).

- Add the OAuth client credentials extension (`io.modelcontextprotocol/oauth-client-credentials`). `@mokei/http-client` exports `createClientCredentialsMiddleware`, which runs the client credentials grant with a signed `private_key_jwt` assertion, plus `createWebCryptoAssertionSigner` and the `ClientAssertionSigner` type. `createHTTPClient` and the host's `addHTTPContext` accept `clientCredentials` to build the middleware and declare the extension; combining it with `fetchMiddleware` throws. `ContextClient` and `ContextServer` take `oauthClientCredentials: true` to declare or advertise it, on both protocol revisions. Client assertions are built by `createClientAssertion` from `@kokuin/oauth`, which requires `@kokuin/oauth` 0.7.7 or later.

- Add the Skills over MCP extension (`io.modelcontextprotocol/skills`, `2026-07-28`) as the `@mokei/extension-skills`, `-server`, `-client` and `-node` packages. `@mokei/context-protocol` exports the skill schemas and the `SKILLS` registry entry. `@mokei/context-server` takes an `extensions` option on `ContextServer`, and `@mokei/context-client` an `extensions` option on `ContextClient`. `@mokei/extension-skills-server` exports `createSkillCatalog` and `skillsServerExtension`, serving `skills/list`, `skills/get`, `skill://` files and optional `resources/directory/read`. `@mokei/extension-skills-node` exports `loadSkillCatalog` and `loadSkillDefinitions`. `@mokei/extension-skills-client` exports `createSkillsClient` with `listSkills`, `getSkill`, `readResourceDirectory` and `readSkillFile`, which verifies listed URIs, sizes, digests and frontmatter and throws `SkillVerificationError` on a mismatch.

- Replace hand-kept waiter and listener sets with `@sozai/event` emitters: the context client's task waiter, subscription and per-URI resource listeners, the context server's per-task record listeners, and the agent session's event channel. A throwing listener no longer stops later listeners for the same notification; each error is still reported to `onError` (client) or the caller (server).

## 0.16.2

### Patch Changes

- Settle input-required flows when the client closes. Disposing the client (including `ContextHost.remove`) or losing its transport now aborts the signal passed to a waiting `elicit`, `createMessage` or `listRoots` handler and rejects the pending request with `TransportClosedError`, even if the handler ignores its signal.

## 0.16.1

### Patch Changes

- Reconnect lost contexts. `reconnect: true | ReconnectOptions` on `addLocalContext`, `addHTTPContext`, `addDirectContext` and the session equivalents rebuilds a context after a transport loss, with backoff, a call gate (`ContextUnavailableError`, whose `cause` is the terminal `ReconnectExhaustedError` or `AuthRequiredError`), `context:reconnecting`, `context:reconnected`, `context:failed`, `context:removed` and `resource:subscription-lost` events, and restoration of resource subscriptions. Stdio contexts accept `respawn` to change spawn params per loss. `HTTPTransport` emits connection events and `dispose({ terminateSession })`, an interrupted task rejects with `TaskInterruptedError`, and the CLI chat shows reconnect notices. Reconnect is off by default; HTTP and direct contexts now emit `context:added`.

- Route `2026-07-28` elicitations to a per-call handler (`callTool`, `getPrompt`, `readResource`, `waitForTask`; host `callTool`, `callNamespacedTool`, `getPrompt`).

- React Native support and safer HTTP auth: `HTTPTransport`, `addHTTPContext` and `createOAuthMiddleware` take a `@sozai/runtime` `runtime` for `fetch` and random values. An interactive OAuth sign-in no longer runs under the request timeout (new `authorizationTimeout`, default 10 minutes). Credentialed requests never follow redirects. The OAuth client flow runs on `@kokuin/oauth` 0.7.4. New `tracing.payloads: 'never'` keeps content and error message text out of telemetry, and the content-capture environment variable cannot override it.

## 0.16.0

### Minor Changes

- Move to enkaku 0.23, kokuin 0.7, `@teikyo/oauth` 0.3 and `@hozon/adapter` 0.3. A host must use the same lines. Kokuin 0.7 signing takes `identity.signToken({ payload })`.

### Patch Changes

- `MOKEI_VERSION` (exported from `@mokei/context-protocol` and `@mokei/context-server`) replaces stale hard-coded versions: the default MCP `clientInfo`, the decision-flow, fetch, sqlite and system-one `serverInfo`, and the `mokei` tracer and meter scopes now report the package version.

- Updated dependencies:
  - @mokei/context-protocol@0.16.0
  - @mokei/context-rpc@0.16.0
  - @mokei/logger@0.16.0

## 0.15.0

### Minor Changes

- Add JSON-authored, resumable System One decision flows (`@mokei/decision-flow`, `@mokei/decision-flow-server`) as MCP task-backed tools: static checking, retries, tracing, input elicitation, recovery, per-run approval grants, and flow references with `list_flows` and an input `decline` edge. `check_flow` reports `tool_invalid_schema` for uncompilable tool schemas. Breaking: `checkFlow` and `createDecisionFlowServer` return promises, `checkFlow` requires a `registry`, `flowPlan` takes a `lookup` argument.

- Add durable flows. New packages: `@mokei/flow-host` (portable runtime with approval queue, input inbox, recovery), `@mokei/flow-host-node` (SQLite stores, retention), `@mokei/flow-client` (`FlowControl`, flow MCP server), `@mokei/app-node` (`mokei.json`, single `mokei.db`, telemetry), `@mokei/host-desktop` (native dialogs and notifications; `alerter` on macOS, `zenity` on Linux) and `@mokei/host-monitor` (browser run and inbox monitor). The daemon runs one flow service with live events and startup recovery. CLI gains `mokei daemon`, `flows`, `runs` and `inbox`. Unified traces cover flow runs, MCP requests and contexts, with persistence and monitor history.

  Breaking: `serveHostDaemon` takes a typed `EventEmitter<HostEvents>` from `@sozai/event`. `subscriptions` moves from `ServerParams` to `ServerConfig`.

- Add the MCP Tasks extension for 2026-07-28: durable server tasks, task input and cancellation, authorised subscriptions, automatic client waiting, HTTP routing. Task input history persists in `TaskRecord.inputs`; withdrawn requests reject with `InputRequestWithdrawnError` and identical `requestInput` replays settle outcomes. `TaskManager.update` rejects non-outstanding keys with -32602. Add MRTR (SEP-2322) fixes: typed `allowInputRequired`, empty `inputRequests` rejected, exported `defaultMintRequestState`.

- Align telemetry with the OpenTelemetry GenAI and MCP semantic conventions: `chat`, `invoke_agent` and `execute_tool` spans, MCP and GenAI metrics, OTLP metrics export, `tracing.parentFrom`, opt-in content capture. Breaking: span names (`mcp.<method>` → `<method> [target]`, `flow.run` → `invoke_workflow {flowID}`, `decision.predict` → `predict {model}`) and attributes (`run.id` → `mokei.run.id`, `flow.id` → `mokei.flow.id`, `mcp.transport` → `network.transport`, `system_one.*` → `gen_ai.*` or `mokei.system_one.*`). Stored traces are not migrated.

- Breaking: error classes and positional constructors take a single params object (`new TokenVerificationError({ code, message })`, `ProxyHost({ client })`) with read-only getters and exported `<ClassName>Params` types. `ContextHost` drops `_contexts`, `_localTools`, `_events`, `_dispose`; use `contexts`, `localTools`, `events` and `ContextHostParams.dispose`. `initializeTimeout` → `setupTimeout`. Flow-host drops `TERMINAL_STATES`; use `isTerminalRunState` from flow-client.

- Breaking: stdio `Session.addContext` and the `NodeContextHost`-typed `contextHost` move to `NodeSession` in the new `@mokei/session-node`; `@mokei/session` is portable and React Native safe, and `AgentSession` accepts either. Elicitation works across both MCP revisions with host handlers, context opt-outs, streamed agent events (including `elicitation-complete`) and cancellation. `cancelToolCall(id?)` cancels one call, or all in-flight calls when omitted.

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.

### Patch Changes

- Updated dependencies:
  - @mokei/context-protocol@0.15.0
  - @mokei/context-rpc@0.15.0
  - @mokei/logger@0.15.0
