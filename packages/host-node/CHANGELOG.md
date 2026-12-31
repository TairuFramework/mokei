# @mokei/host-node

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
  - @mokei/context-client@0.17.0
  - @mokei/host@0.17.0
  - @mokei/host-protocol@0.17.0
  - @mokei/http-client@0.17.0

## 0.16.4

### Patch Changes

- Move to kokuin 0.9 and the matching Enkaku, Teikyo and Tejika releases. Classical X25519 agreement identities are no longer supported - use X-Wing.

## 0.16.3

### Patch Changes

- Breaking: `ContextClient` no longer declares the Tasks extension by default. Pass `tasks: true` (also accepted by `ContextHost`, `NodeContextHost`, `createHostedContext`, `Session` and `NodeSession`) to receive task results, as the MCP extensions spec requires explicit opt-in. With `tasks: false`, `client.tasks.*`, `waitForTask` and listening with `taskIds` are refused locally with `MethodNotInRevisionError` (its hint names the extension).

  Breaking: `HandlerRequest.clientCapabilities` is now required in `@mokei/context-server`. Code that builds `HandlerRequest` objects by hand must supply it.

  `createFlowHost` and `addDecisionFlow` now require a tasks-enabled session (`tasks: true`) and throw otherwise.

  Extensions are described by a registry in `@mokei/context-protocol` (`EXTENSIONS`, `readExtension`). A peer declaring an extension with an unknown settings `revision` is treated as not supporting it. `ContextClient.getServerExtension()` reads the server's declared extensions. Servers gate extension methods from the registry and advertise extensions per revision: through `initialize` on `2025-11-25` where an extension supports that revision, and through `server/discover` on `2026-07-28`.

- Add the Events MCP extension (`io.modelcontextprotocol/events`, `2026-07-28`) as the `@mokei/extension-events-server` and `@mokei/extension-events-client` packages, and the `mokei events list` and `mokei events watch` CLI commands. `@mokei/context-protocol` exports the Events schemas, error codes and the `EVENTS` registry entry, wired into the `2026-07-28` revision. `@mokei/context-server` lets extensions declare uncached methods, streaming methods (with Web Streams backpressure) and `subscriptions/listen` filter keys. `@mokei/http-server` serves streaming extension methods as held exchanges on stateless `2026-07-28` requests. `@mokei/context-client` adds hooks for extension streams and listen filter keys, and `ContextClient.closedSignal`, aborted once the transport closed. `@mokei/context-rpc` exports `toRPCError`, shared by `errorResponse`. `@mokei/extension-events-server` exports `createEventCatalog` (its `events` source fires `listChanged` and `removed`), `createMemoryEventStore` and `eventsServerExtension`, serving `events/list`, `events/poll` and `events/stream`; an `EventStore` may implement `purge` so a removed event type's retained events are dropped. `@mokei/extension-events-client` exports `createEventsClient` with `listEvents`, `listAllEvents`, `poll`, `stream`, a resilient `watch` (ended with an `EventsWatchError` once the client's `closedSignal` aborts or after `maxAttempts` consecutive failures, default 100) and `onListChanged`. `@mokei/host` `createHostedContext` and `@mokei/host-node` `spawnHostedContext` take an `extensions` option, forwarded to the `ContextClient`. `mokei events list|watch` spawns a stdio server and prints JSON lines; `watch` takes `--max-attempts`.

  Inbound requests that fail the wire schema are now answered with JSON-RPC 2.0's staged codes instead of a blanket `INVALID_REQUEST` (-32600): a method the resolved revision does not serve (unknown, another revision's, or a `2025-11-25` request for `events/*` or `skills/*`) is `METHOD_NOT_FOUND` (-32601), and a served method whose message fails its schema is `INVALID_PARAMS` (-32602). Only a malformed JSON-RPC envelope stays `INVALID_REQUEST`. Peers that matched -32600 for these cases now see -32601 or -32602. `@mokei/context-rpc` adds the `assertMethodServed` hook to `RPCParams`; `ContextServer` and `ContextClient` supply it.

## 0.16.2

## 0.16.1

### Patch Changes

- Reconnect lost contexts. `reconnect: true | ReconnectOptions` on `addLocalContext`, `addHTTPContext`, `addDirectContext` and the session equivalents rebuilds a context after a transport loss, with backoff, a call gate (`ContextUnavailableError`, whose `cause` is the terminal `ReconnectExhaustedError` or `AuthRequiredError`), `context:reconnecting`, `context:reconnected`, `context:failed`, `context:removed` and `resource:subscription-lost` events, and restoration of resource subscriptions. Stdio contexts accept `respawn` to change spawn params per loss. `HTTPTransport` emits connection events and `dispose({ terminateSession })`, an interrupted task rejects with `TaskInterruptedError`, and the CLI chat shows reconnect notices. Reconnect is off by default; HTTP and direct contexts now emit `context:added`.

- **Behaviour change:** callers that pass `env` must now include `PATH` (and anything else the server needs). The command is looked up with the child's `PATH`, so `command: 'node'` with `env: { API_KEY }` and no `PATH` fails with `ENOENT`.

  Spawn stdio contexts with exactly the given `env`: an explicit `env` is now the child's whole environment and no longer merges with the parent's `process.env`, so daemon variables stop leaking into MCP servers. Omit `env` to inherit the parent environment. On Windows, libuv still adds a few non-sensitive system variables (`PATH`, `TEMP`, `USERPROFILE`, `USERNAME`, `SYSTEMROOT`), and `env` keys that differ only by case can collide.

- React Native support and safer HTTP auth: `HTTPTransport`, `addHTTPContext` and `createOAuthMiddleware` take a `@sozai/runtime` `runtime` for `fetch` and random values. An interactive OAuth sign-in no longer runs under the request timeout (new `authorizationTimeout`, default 10 minutes). Credentialed requests never follow redirects. The OAuth client flow runs on `@kokuin/oauth` 0.7.4. New `tracing.payloads: 'never'` keeps content and error message text out of telemetry, and the content-capture environment variable cannot override it.

## 0.16.0

### Minor Changes

- OAuth hardening. `2025-11-25` HTTP sessions are now bound to the issuer and subject that sent `initialize`: a request from any other identity naming the session (POST, GET or DELETE) gets the same 404 as an unknown session. Session handlers receive each request's own auth through the new `ContextServer` `resolveAuth` param, which `createServer` now receives alongside `auth`. `request.auth` is a `RequestAuth` that adds `expiresAt` and `claims` (the verifier's decoded claims, surfaced from `AuthInfo.raw`). On the client, a generic `KeyValueStore<V>` (`get`, `set`, `delete`, `keys`, atomic `update`) is exported with `createMemoryStore` and, in `@mokei/host-node`, `createJSONFileStore`, whose writes are locked across processes. `TokenStore` is now `KeyValueStore<StoredTokens>`. **Breaking:** `TokenStore.clear` is renamed `delete`, and `update` and `keys` are required. Tokens are keyed by `tokenStoreKey({ resource, clientID, scopes })`, so existing stored tokens are ignored and each user signs in once. Middlewares sharing a store share in-flight refreshes and sign-ins, refreshes run inside `store.update` (so processes sharing a tokens file redeem a rotating refresh token once), and sign-ins through one handler run one at a time.

- OS keychain token store and `mokei auth`. `@mokei/host-node` adds `createKeychainStore<V>`, a `KeyValueStore` in the OS keychain through `@napi-rs/keyring` (loaded on first use; a `KeychainBackend` can be injected), and `createKeychainTokenStore()` for OAuth tokens under the `mokei-oauth` service. The keychain has no locking, so writes hold a lock file in mokei's state directory. The JSON file store and the keychain store now both lock with `@sozai/lock`, replacing mokei's own heartbeat lock. A holder whose process is provably alive is never taken over, and `staleLockMs` (default now 60000) applies only when the holder's liveness cannot be proven. An older mokei sharing a tokens file may still take over a lock this version holds for more than its 10-second heartbeat window. A missing or inaccessible keychain fails with `KeychainUnavailableError`. `createNodeOAuthMiddleware` takes `keychain`, mutually exclusive with `tokensPath`, and the CLI's `/context add-http` takes `--oauth-keychain`. Persistence stays opt-in. `@mokei/http-client` adds `revokeTokens` (RFC 7009: refresh token first, then access token; `unsupported_token_type` is skipped) and exports `canonicalResource`. AS metadata now reads `revocation_endpoint`, and an empty OAuth response body parses as `{}`. New CLI commands: `mokei auth list` shows stored sign-ins (never tokens), and `mokei auth logout <resource>` revokes, then deletes, every sign-in for a resource. It deletes even when revocation fails, exiting `1`. Both take `--keychain` or `--tokens <path>`, and logout also takes `--client-id` and `--no-revoke`.

- Unified traces follow-ons. Context traces are named by their server: the recorder reads open spans live, so `mokei.server.name` (now also set by the daemon proxy from `initialize` or `server/discover`) reaches trace summaries and open-span snapshots. It is a summary attribute and part of the search text. A new `trace_calls` index records spans that call into another trace (`mokei.context.trace_id`). `traces.get` returns them as `calls` with `callsTruncated`, and the monitor lists them under "Called from". A new `traces.logs` procedure pages a trace's logs newest first, by span, before a time or with a cursor, and the monitor uses it for "Load older logs". A child-only summary delta dropped at the hydration limit is now looked up and counted as lost when its trace is indexed, and one left after hydration fails for good is counted too. **Breaking:** `events` takes a `{ types? }` param, and the daemon subscribes only to those types (`flow-client` asks for its three flow events). Every caller must now send `param` (`{}` for all events), so restart the daemon after upgrading. **Breaking:** `context:message` is removed from the `events` stream and from `@mokei/host-protocol`; MCP traffic is carried by trace spans.

- Move to enkaku 0.23, kokuin 0.7, `@teikyo/oauth` 0.3 and `@hozon/adapter` 0.3. A host must use the same lines. Kokuin 0.7 signing takes `identity.signToken({ payload })`.

### Patch Changes

- Updated dependencies:
  - @mokei/context-client@0.16.0
  - @mokei/context-protocol@0.16.0
  - @mokei/host@0.16.0
  - @mokei/host-protocol@0.16.0
  - @mokei/http-client@0.16.0
  - @mokei/logger@0.16.0

## 0.15.0

### Minor Changes

- Add durable flows. New packages: `@mokei/flow-host` (portable runtime with approval queue, input inbox, recovery), `@mokei/flow-host-node` (SQLite stores, retention), `@mokei/flow-client` (`FlowControl`, flow MCP server), `@mokei/app-node` (`mokei.json`, single `mokei.db`, telemetry), `@mokei/host-desktop` (native dialogs and notifications; `alerter` on macOS, `zenity` on Linux) and `@mokei/host-monitor` (browser run and inbox monitor). The daemon runs one flow service with live events and startup recovery. CLI gains `mokei daemon`, `flows`, `runs` and `inbox`. Unified traces cover flow runs, MCP requests and contexts, with persistence and monitor history.

  Breaking: `serveHostDaemon` takes a typed `EventEmitter<HostEvents>` from `@sozai/event`. `subscriptions` moves from `ServerParams` to `ServerConfig`.

- Align telemetry with the OpenTelemetry GenAI and MCP semantic conventions: `chat`, `invoke_agent` and `execute_tool` spans, MCP and GenAI metrics, OTLP metrics export, `tracing.parentFrom`, opt-in content capture. Breaking: span names (`mcp.<method>` → `<method> [target]`, `flow.run` → `invoke_workflow {flowID}`, `decision.predict` → `predict {model}`) and attributes (`run.id` → `mokei.run.id`, `flow.id` → `mokei.flow.id`, `mcp.transport` → `network.transport`, `system_one.*` → `gen_ai.*` or `mokei.system_one.*`). Stored traces are not migrated.

- Breaking: error classes and positional constructors take a single params object (`new TokenVerificationError({ code, message })`, `ProxyHost({ client })`) with read-only getters and exported `<ClassName>Params` types. `ContextHost` drops `_contexts`, `_localTools`, `_events`, `_dispose`; use `contexts`, `localTools`, `events` and `ContextHostParams.dispose`. `initializeTimeout` → `setupTimeout`. Flow-host drops `TERMINAL_STATES`; use `isTerminalRunState` from flow-client.

- Breaking: stdio `Session.addContext` and the `NodeContextHost`-typed `contextHost` move to `NodeSession` in the new `@mokei/session-node`; `@mokei/session` is portable and React Native safe, and `AgentSession` accepts either. Elicitation works across both MCP revisions with host handlers, context opt-outs, streamed agent events (including `elicitation-complete`) and cancellation. `cancelToolCall(id?)` cancels one call, or all in-flight calls when omitted.

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.

### Patch Changes

- Updated dependencies:
  - @mokei/context-client@0.15.0
  - @mokei/context-protocol@0.15.0
  - @mokei/host@0.15.0
  - @mokei/host-protocol@0.15.0
  - @mokei/http-client@0.15.0
  - @mokei/logger@0.15.0
