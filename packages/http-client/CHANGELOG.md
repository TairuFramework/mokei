# @mokei/http-client

## 0.17.3

### Patch Changes

- Give unreadable task records, run records and stored credentials the coded errors `TASK_RECORD_UNREADABLE`, `RUN_RECORD_UNREADABLE` and `STORED_VALUE_UNREADABLE`.

- Move to the current Enkaku, Hozon, Kokuin, Sozai, Teikyo and Tejika releases, so that an installation has only one copy of each.

## 0.17.2

### Patch Changes

- When a server refuses the notification stream with HTTP 400, 401 or 403, the client reports `stream-refused` and the host keeps the session open. An `AuthRequiredError` counts as 401. A successful non-handshake POST retries the stream, at most once every 30 seconds even if it opens briefly. Opening the stream allows another refusal event. A new handshake resets both limits and replaces the stream after `notifications/initialized`.

## 0.17.1

### Patch Changes

- The HTTP transport checks the shape of each message that it receives. An answer that is not the reply to its request fails that request with a fixed message, and later requests go on. A stream skips events that are not messages. Its request fails if the stream ends without the reply and held such an event, an error without an ID, or a reply to a request that is not open. An answer with status 200 and another content type fails its request too. A connection that is lost while an answer is read is reported as a network failure.

  The HTTP handler answers 400 `Invalid message` to a body that is not a JSON object, to a request whose ID is not a string or a number, and to `initialize` without an ID. A body nested more than 128 levels deep gets 400 `Invalid JSON`.

- The keychain store and the JSON file store throw `StoredValueUnreadableError` for a value that cannot be read, and keep it until it is set or deleted. The error names the keychain service or the file and how to repair it, not the content. The JSON file store does not write to a file that is not a JSON object. Both stores take an optional `check`, and the OAuth token stores use it for the tokens. The client credentials grant replaces an entry that cannot be read, because it needs no user.

  `mokei auth list` shows such a sign-in as unreadable, and `mokei auth logout` deletes it without revocation.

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

## 0.16.4

### Patch Changes

- Move to kokuin 0.9 and the matching Enkaku, Teikyo and Tejika releases. Classical X25519 agreement identities are no longer supported - use X-Wing.

## 0.16.3

### Patch Changes

- Add the OAuth client credentials extension (`io.modelcontextprotocol/oauth-client-credentials`). `@mokei/http-client` exports `createClientCredentialsMiddleware`, which runs the client credentials grant with a signed `private_key_jwt` assertion, plus `createWebCryptoAssertionSigner` and the `ClientAssertionSigner` type. `createHTTPClient` and the host's `addHTTPContext` accept `clientCredentials` to build the middleware and declare the extension; combining it with `fetchMiddleware` throws. `ContextClient` and `ContextServer` take `oauthClientCredentials: true` to declare or advertise it, on both protocol revisions. Client assertions are built by `createClientAssertion` from `@kokuin/oauth`, which requires `@kokuin/oauth` 0.7.7 or later.

- Use `@sozai/http-util` for loopback-host checks and `Retry-After` parsing. The OAuth loopback check now accepts the whole `127.0.0.0/8` range and any IPv6 loopback spelling. A `Retry-After` delay must be whole seconds, and an HTTP date must start with a weekday.

- Move to the Sozai package split: byte comparison from @sozai/bytes, JSON helpers from @sozai/json. Move to @kokuin/oauth 0.7.8 and @sozai/runtime 0.1.1.

## 0.16.2

## 0.16.1

### Patch Changes

- Reconnect lost contexts. `reconnect: true | ReconnectOptions` on `addLocalContext`, `addHTTPContext`, `addDirectContext` and the session equivalents rebuilds a context after a transport loss, with backoff, a call gate (`ContextUnavailableError`, whose `cause` is the terminal `ReconnectExhaustedError` or `AuthRequiredError`), `context:reconnecting`, `context:reconnected`, `context:failed`, `context:removed` and `resource:subscription-lost` events, and restoration of resource subscriptions. Stdio contexts accept `respawn` to change spawn params per loss. `HTTPTransport` emits connection events and `dispose({ terminateSession })`, an interrupted task rejects with `TaskInterruptedError`, and the CLI chat shows reconnect notices. Reconnect is off by default; HTTP and direct contexts now emit `context:added`.

- `NetworkError` now redacts every URL form (`https:host/path`, `data:`) from its message and sanitized cause, and only keeps standard error names.

- React Native support and safer HTTP auth: `HTTPTransport`, `addHTTPContext` and `createOAuthMiddleware` take a `@sozai/runtime` `runtime` for `fetch` and random values. An interactive OAuth sign-in no longer runs under the request timeout (new `authorizationTimeout`, default 10 minutes). Credentialed requests never follow redirects. The OAuth client flow runs on `@kokuin/oauth` 0.7.4. New `tracing.payloads: 'never'` keeps content and error message text out of telemetry, and the content-capture environment variable cannot override it.

## 0.16.0

### Minor Changes

- Per-tool OAuth scopes with step-up. `createTool({ scopes })` (and `GenericToolDefinition.scopes`) declares the scopes a tool needs on top of the server-wide ones. They are never listed in `tools/list`. `ContextServer.requiredScopes(request)` reports them for a `tools/call`. `ContextServer` rejects a call whose auth lacks them with `INVALID_REQUEST` and `data: { error: 'insufficient_scope', scopes }`; without auth, scopes are not enforced. The HTTP handler answers such a call before dispatch with `403` and `WWW-Authenticate: Bearer error="insufficient_scope", scope=…, resource_metadata=…`, on both `2025-11-25` sessions and `2026-07-28` stateless requests. It reads the tool from the parsed body, never from the `Mcp-Method`/`Mcp-Name` headers. New: `HTTPHandlerParams.oauth` (`resourceMetadataURL`, `requiredScopes`, filled in by `mcpPlugin`), `runStatelessExchange`'s `authorize` hook and `insufficientScopeResponse`. The client OAuth middleware steps up on that `403`: it re-authorises for the configured, held and challenged scopes, stores the token under the same key with the new `StoredTokens.requestedScopes`, and retries once. Refreshes and re-authorisations keep the wider scopes, a 401 challenge's `scope` joins the authorisation request, and `stepUp: false` opts out. `parseBearerChallenge` is exported.

- OAuth hardening. `2025-11-25` HTTP sessions are now bound to the issuer and subject that sent `initialize`: a request from any other identity naming the session (POST, GET or DELETE) gets the same 404 as an unknown session. Session handlers receive each request's own auth through the new `ContextServer` `resolveAuth` param, which `createServer` now receives alongside `auth`. `request.auth` is a `RequestAuth` that adds `expiresAt` and `claims` (the verifier's decoded claims, surfaced from `AuthInfo.raw`). On the client, a generic `KeyValueStore<V>` (`get`, `set`, `delete`, `keys`, atomic `update`) is exported with `createMemoryStore` and, in `@mokei/host-node`, `createJSONFileStore`, whose writes are locked across processes. `TokenStore` is now `KeyValueStore<StoredTokens>`. **Breaking:** `TokenStore.clear` is renamed `delete`, and `update` and `keys` are required. Tokens are keyed by `tokenStoreKey({ resource, clientID, scopes })`, so existing stored tokens are ignored and each user signs in once. Middlewares sharing a store share in-flight refreshes and sign-ins, refreshes run inside `store.update` (so processes sharing a tokens file redeem a rotating refresh token once), and sign-ins through one handler run one at a time.

- OS keychain token store and `mokei auth`. `@mokei/host-node` adds `createKeychainStore<V>`, a `KeyValueStore` in the OS keychain through `@napi-rs/keyring` (loaded on first use; a `KeychainBackend` can be injected), and `createKeychainTokenStore()` for OAuth tokens under the `mokei-oauth` service. The keychain has no locking, so writes hold a lock file in mokei's state directory. The JSON file store and the keychain store now both lock with `@sozai/lock`, replacing mokei's own heartbeat lock. A holder whose process is provably alive is never taken over, and `staleLockMs` (default now 60000) applies only when the holder's liveness cannot be proven. An older mokei sharing a tokens file may still take over a lock this version holds for more than its 10-second heartbeat window. A missing or inaccessible keychain fails with `KeychainUnavailableError`. `createNodeOAuthMiddleware` takes `keychain`, mutually exclusive with `tokensPath`, and the CLI's `/context add-http` takes `--oauth-keychain`. Persistence stays opt-in. `@mokei/http-client` adds `revokeTokens` (RFC 7009: refresh token first, then access token; `unsupported_token_type` is skipped) and exports `canonicalResource`. AS metadata now reads `revocation_endpoint`, and an empty OAuth response body parses as `{}`. New CLI commands: `mokei auth list` shows stored sign-ins (never tokens), and `mokei auth logout <resource>` revokes, then deletes, every sign-in for a resource. It deletes even when revocation fails, exiting `1`. Both take `--keychain` or `--tokens <path>`, and logout also takes `--client-id` and `--no-revoke`.

- Move to enkaku 0.23, kokuin 0.7, `@teikyo/oauth` 0.3 and `@hozon/adapter` 0.3. A host must use the same lines. Kokuin 0.7 signing takes `identity.signToken({ payload })`.

### Patch Changes

- OAuth scope follow-ons and SEP-2243 header validation. Prompts (`createPrompt({ scopes })`) and resources (`ResourceDefinitions.scopes`, a list or a synchronous function of the URI) can require scopes, enforced on `prompts/get` and `resources/read` exactly like tool scopes, including the HTTP `403 insufficient_scope` and client step-up. `ContextServer.requiredScopes` covers all three. `tools/list` and `prompts/list` now advertise scopes under `_meta['dev.mokei/scopes']` (`SCOPES_META_KEY`). They are not filtered by the caller's scopes. **Breaking:** on `2026-07-28` the HTTP server now validates the SEP-2243 standard request headers against the body. A request must carry `MCP-Protocol-Version` and `Mcp-Method`, plus `Mcp-Name` on `tools/call`, `prompts/get`, `resources/read` and `tasks/get|update|cancel`, and every header must agree with the body. A missing or disagreeing header is rejected with `400` and JSON-RPC `-32020` (`data.mismatch: { header, body }`), which also replaces the old plain-text `400` for a version mismatch. `@mokei/http-client` already sends these headers. Hand-built requests must add them. `validateStandardHeaders` and `decodeHeaderValue` are exported from `@mokei/http-server`, and `MCP_NAME_HEADER_SOURCE` from `@mokei/context-protocol`, which `@mokei/http-client` now reads too.

- SEP-2243 `Mcp-Param-*` validation on the server. On a `2026-07-28` `tools/call`, the HTTP server checks each `Mcp-Param-{Name}` header against the arguments the tool's `x-mcp-header` annotations name. An absent or `null` argument needs no header, numbers compare numerically, and tools with invalid annotations are skipped. A missing, badly encoded or different header is rejected with `400` and `-32020`, and `data.mismatch.header` names the `Mcp-Param-*` header. This runs before the scope check. New: `validateParamHeaders` (`@mokei/http-server`) and `ContextServer.toolInputSchema(name)`. `collectHeaderAnnotations`, `isValidHeaderParamName` and their types move to `@mokei/context-protocol`, and `@mokei/http-client` still re-exports them. Fix: the client's stale-schema refresh now reads a `tools/list` answer sent over SSE. Before, it only accepted JSON, so the refresh-and-retry never worked against a stateless mokei server.

- Updated dependencies:
  - @mokei/context-client@0.16.0
  - @mokei/context-protocol@0.16.0
  - @mokei/logger@0.16.0

## 0.15.0

### Minor Changes

- Server OAuth exports removed in favour of `@teikyo/oauth`. `serveHTTP` is async, returns a `@sozai/http-server` `HTTPServer` (use `server.url`), answers `503` for verifier outages, and derives protected resource metadata from `auth.resource` (`auth.resourceMetadataURL` removed). Add `mcpPlugin` and `HTTPHandler.shutdown()`. JWKS and metadata fetch failures return 500 instead of 401. The OAuth client clears tokens and re-authorises on `invalid_grant`.

- Add the MCP Tasks extension for 2026-07-28: durable server tasks, task input and cancellation, authorised subscriptions, automatic client waiting, HTTP routing. Task input history persists in `TaskRecord.inputs`; withdrawn requests reject with `InputRequestWithdrawnError` and identical `requestInput` replays settle outcomes. `TaskManager.update` rejects non-outstanding keys with -32602. Add MRTR (SEP-2322) fixes: typed `allowInputRequired`, empty `inputRequests` rejected, exported `defaultMintRequestState`.

- Breaking: error classes and positional constructors take a single params object (`new TokenVerificationError({ code, message })`, `ProxyHost({ client })`) with read-only getters and exported `<ClassName>Params` types. `ContextHost` drops `_contexts`, `_localTools`, `_events`, `_dispose`; use `contexts`, `localTools`, `events` and `ContextHostParams.dispose`. `initializeTimeout` → `setupTimeout`. Flow-host drops `TERMINAL_STATES`; use `isTerminalRunState` from flow-client.

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.

### Patch Changes

- Updated dependencies:
  - @mokei/context-client@0.15.0
  - @mokei/context-protocol@0.15.0
  - @mokei/logger@0.15.0
