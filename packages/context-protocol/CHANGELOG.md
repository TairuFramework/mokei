# @mokei/context-protocol

## 0.16.3

### Patch Changes

- Breaking: `ContextClient` no longer declares the Tasks extension by default. Pass `tasks: true` (also accepted by `ContextHost`, `NodeContextHost`, `createHostedContext`, `Session` and `NodeSession`) to receive task results, as the MCP extensions spec requires explicit opt-in. With `tasks: false`, `client.tasks.*`, `waitForTask` and listening with `taskIds` are refused locally with `MethodNotInRevisionError` (its hint names the extension).

  Breaking: `HandlerRequest.clientCapabilities` is now required in `@mokei/context-server`. Code that builds `HandlerRequest` objects by hand must supply it.

  `createFlowHost` and `addDecisionFlow` now require a tasks-enabled session (`tasks: true`) and throw otherwise.

  Extensions are described by a registry in `@mokei/context-protocol` (`EXTENSIONS`, `readExtension`). A peer declaring an extension with an unknown settings `revision` is treated as not supporting it. `ContextClient.getServerExtension()` reads the server's declared extensions. Servers gate extension methods from the registry and advertise extensions per revision: through `initialize` on `2025-11-25` where an extension supports that revision, and through `server/discover` on `2026-07-28`.

- Add the Events MCP extension (`io.modelcontextprotocol/events`, `2026-07-28`) as the `@mokei/extension-events-server` and `@mokei/extension-events-client` packages, and the `mokei events list` and `mokei events watch` CLI commands. `@mokei/context-protocol` exports the Events schemas, error codes and the `EVENTS` registry entry, wired into the `2026-07-28` revision. `@mokei/context-server` lets extensions declare uncached methods, streaming methods (with Web Streams backpressure) and `subscriptions/listen` filter keys. `@mokei/http-server` serves streaming extension methods as held exchanges on stateless `2026-07-28` requests. `@mokei/context-client` adds hooks for extension streams and listen filter keys, and `ContextClient.closedSignal`, aborted once the transport closed. `@mokei/context-rpc` exports `toRPCError`, shared by `errorResponse`. `@mokei/extension-events-server` exports `createEventCatalog` (its `events` source fires `listChanged` and `removed`), `createMemoryEventStore` and `eventsServerExtension`, serving `events/list`, `events/poll` and `events/stream`; an `EventStore` may implement `purge` so a removed event type's retained events are dropped. `@mokei/extension-events-client` exports `createEventsClient` with `listEvents`, `listAllEvents`, `poll`, `stream`, a resilient `watch` (ended with an `EventsWatchError` once the client's `closedSignal` aborts or after `maxAttempts` consecutive failures, default 100) and `onListChanged`. `@mokei/host` `createHostedContext` and `@mokei/host-node` `spawnHostedContext` take an `extensions` option, forwarded to the `ContextClient`. `mokei events list|watch` spawns a stdio server and prints JSON lines; `watch` takes `--max-attempts`.

  Inbound requests that fail the wire schema are now answered with JSON-RPC 2.0's staged codes instead of a blanket `INVALID_REQUEST` (-32600): a method the resolved revision does not serve (unknown, another revision's, or a `2025-11-25` request for `events/*` or `skills/*`) is `METHOD_NOT_FOUND` (-32601), and a served method whose message fails its schema is `INVALID_PARAMS` (-32602). Only a malformed JSON-RPC envelope stays `INVALID_REQUEST`. Peers that matched -32600 for these cases now see -32601 or -32602. `@mokei/context-rpc` adds the `assertMethodServed` hook to `RPCParams`; `ContextServer` and `ContextClient` supply it.

- Add the OAuth client credentials extension (`io.modelcontextprotocol/oauth-client-credentials`). `@mokei/http-client` exports `createClientCredentialsMiddleware`, which runs the client credentials grant with a signed `private_key_jwt` assertion, plus `createWebCryptoAssertionSigner` and the `ClientAssertionSigner` type. `createHTTPClient` and the host's `addHTTPContext` accept `clientCredentials` to build the middleware and declare the extension; combining it with `fetchMiddleware` throws. `ContextClient` and `ContextServer` take `oauthClientCredentials: true` to declare or advertise it, on both protocol revisions. Client assertions are built by `createClientAssertion` from `@kokuin/oauth`, which requires `@kokuin/oauth` 0.7.7 or later.

- Add the Skills over MCP extension (`io.modelcontextprotocol/skills`, `2026-07-28`) as the `@mokei/extension-skills`, `-server`, `-client` and `-node` packages. `@mokei/context-protocol` exports the skill schemas and the `SKILLS` registry entry. `@mokei/context-server` takes an `extensions` option on `ContextServer`, and `@mokei/context-client` an `extensions` option on `ContextClient`. `@mokei/extension-skills-server` exports `createSkillCatalog` and `skillsServerExtension`, serving `skills/list`, `skills/get`, `skill://` files and optional `resources/directory/read`. `@mokei/extension-skills-node` exports `loadSkillCatalog` and `loadSkillDefinitions`. `@mokei/extension-skills-client` exports `createSkillsClient` with `listSkills`, `getSkill`, `readResourceDirectory` and `readSkillFile`, which verifies listed URIs, sizes, digests and frontmatter and throws `SkillVerificationError` on a mismatch.

## 0.16.2

## 0.16.1

### Patch Changes

- Adopt upstream fixes: runtime schema validators come from `@sozai/schema`'s `createValidatorCache` (decision flow graphs now share a bounded cache by default), the monitor ends SSE sessions with the enkaku bridge's `dispose()` on daemon reconnect, `serveHTTP` reads the MCP handler with `HTTPServer.use`, and `MOKEI_VERSION` reports 0.16.0. Requires `@enkaku/*` 0.23.2 and `@sozai/http-server` 0.2.2.

## 0.16.0

### Minor Changes

- OAuth scope follow-ons and SEP-2243 header validation. Prompts (`createPrompt({ scopes })`) and resources (`ResourceDefinitions.scopes`, a list or a synchronous function of the URI) can require scopes, enforced on `prompts/get` and `resources/read` exactly like tool scopes, including the HTTP `403 insufficient_scope` and client step-up. `ContextServer.requiredScopes` covers all three. `tools/list` and `prompts/list` now advertise scopes under `_meta['dev.mokei/scopes']` (`SCOPES_META_KEY`). They are not filtered by the caller's scopes. **Breaking:** on `2026-07-28` the HTTP server now validates the SEP-2243 standard request headers against the body. A request must carry `MCP-Protocol-Version` and `Mcp-Method`, plus `Mcp-Name` on `tools/call`, `prompts/get`, `resources/read` and `tasks/get|update|cancel`, and every header must agree with the body. A missing or disagreeing header is rejected with `400` and JSON-RPC `-32020` (`data.mismatch: { header, body }`), which also replaces the old plain-text `400` for a version mismatch. `@mokei/http-client` already sends these headers. Hand-built requests must add them. `validateStandardHeaders` and `decodeHeaderValue` are exported from `@mokei/http-server`, and `MCP_NAME_HEADER_SOURCE` from `@mokei/context-protocol`, which `@mokei/http-client` now reads too.

- SEP-2243 `Mcp-Param-*` validation on the server. On a `2026-07-28` `tools/call`, the HTTP server checks each `Mcp-Param-{Name}` header against the arguments the tool's `x-mcp-header` annotations name. An absent or `null` argument needs no header, numbers compare numerically, and tools with invalid annotations are skipped. A missing, badly encoded or different header is rejected with `400` and `-32020`, and `data.mismatch.header` names the `Mcp-Param-*` header. This runs before the scope check. New: `validateParamHeaders` (`@mokei/http-server`) and `ContextServer.toolInputSchema(name)`. `collectHeaderAnnotations`, `isValidHeaderParamName` and their types move to `@mokei/context-protocol`, and `@mokei/http-client` still re-exports them. Fix: the client's stale-schema refresh now reads a `tools/list` answer sent over SSE. Before, it only accepted JSON, so the refresh-and-retry never worked against a stateless mokei server.

### Patch Changes

- `MOKEI_VERSION` (exported from `@mokei/context-protocol` and `@mokei/context-server`) replaces stale hard-coded versions: the default MCP `clientInfo`, the decision-flow, fetch, sqlite and system-one `serverInfo`, and the `mokei` tracer and meter scopes now report the package version.

## 0.15.0

### Minor Changes

- Add the MCP Tasks extension for 2026-07-28: durable server tasks, task input and cancellation, authorised subscriptions, automatic client waiting, HTTP routing. Task input history persists in `TaskRecord.inputs`; withdrawn requests reject with `InputRequestWithdrawnError` and identical `requestInput` replays settle outcomes. `TaskManager.update` rejects non-outstanding keys with -32602. Add MRTR (SEP-2322) fixes: typed `allowInputRequired`, empty `inputRequests` rejected, exported `defaultMintRequestState`.

- Breaking: error classes and positional constructors take a single params object (`new TokenVerificationError({ code, message })`, `ProxyHost({ client })`) with read-only getters and exported `<ClassName>Params` types. `ContextHost` drops `_contexts`, `_localTools`, `_events`, `_dispose`; use `contexts`, `localTools`, `events` and `ContextHostParams.dispose`. `initializeTimeout` → `setupTimeout`. Flow-host drops `TERMINAL_STATES`; use `isTerminalRunState` from flow-client.
