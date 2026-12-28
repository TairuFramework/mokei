# Architecture

## Project Overview

Mokei is a TypeScript toolkit for creating, interacting with, and monitoring clients and servers using the Model Context Protocol (MCP). It provides a comprehensive framework for building MCP-based applications with AI model integration.

**Repository**: https://github.com/TairuFramework/mokei
**Documentation**: `docs/guides/` for usage guides, `docs/reference/` for reference material,
`docs/agents/` for agent-facing docs

---

## Architecture

```
+-------------------------------------------------------------+
|                     AgentSession                             |
|  (Automatic agent loop with tool execution)                  |
+-------------------------------------------------------------+
|                        Session                               |
|  (High-level abstraction for chat + MCP)                    |
+-------------------------------------------------------------+
|                     ContextHost                              |
|  (Manages multiple MCP server connections)                   |
+----------------------------+---------------------------------+
|   ContextClient            |          Model Providers         |
|   (MCP client)             | (OpenAI, Anthropic, Ollama, Llama)|
+----------------------------+---------------------------------+
|   ContextServer            |                                  |
|   (MCP server)             |                                  |
+-------------------------------------------------------------+
```

### Communication Flow

1. `NodeContextHost` (`@mokei/host-node`) spawns MCP server processes over stdio.
   `ContextHost.addHTTPContext` connects over Streamable HTTP
2. Client resolves the protocol revision, then discovers tools and prompts -- through an
   `initialize` handshake on `2025-11-25`, or lazily on the first call on `2026-07-28`
3. Tools are namespaced as `contextKey:toolName` (or `local:toolName` for local tools)
4. Session routes tool calls to appropriate MCP servers
5. Results are aggregated and returned to model providers

### Protocol Revisions

Two MCP revisions are supported side by side rather than one superseding the other. Each is a
`ProtocolDefinition` in `packages/context-protocol/src/versions/`, and `PROTOCOLS` maps a
revision to its definition.

- `2025-11-25` is stateful. An `initialize` handshake opens every connection, and servers may
  send requests to clients, so `sampling`, `elicitation` and `roots` work here.
- `2026-07-28` is stateless. There is no handshake: a client reads capabilities from
  `server/discover` and sets itself up on its first call. The log level travels per request in
  `_meta`. Servers send no requests: `sampling`, `elicitation` and `roots` work here too, through
  multi round-trip requests (MRTR, SEP-2322) instead of server-initiated ones -- a `tools/call` /
  `prompts/get` / `resources/read` handler that needs client input suspends by returning a
  terminal `resultType: 'input_required'` result, and is re-invoked once the client answers with
  `inputResponses`. The client's `createMessage`/`elicit`/`listRoots` handlers are driven
  automatically by an auto-fulfilment loop, so callers see the same result type as on
  `2025-11-25` by default. Both revisions are now at capability parity. Resource and list-change
  notifications arrive through a long-lived `subscriptions/listen` request, not session
  `resources/subscribe`. The client uses `SubscriptionDriver`. Servers use
  `createSubscriptionHub` and `SubscriptionWriter`. Over HTTP, each listen is a streamed
  exchange handled by `runSubscriptionExchange`.

A client speaks one revision, fixed for the lifetime of its transport. `ContextClient` takes a
`protocolVersion`: a revision, or `'auto'` to probe the server and settle on the newest revision
both sides support. Host contexts and the CLI default to `'auto'`. A server takes
`protocolVersions`, the list it serves. Listing both serves both.

An inbound request that fails the wire schema is answered in JSON-RPC 2.0's stages. A malformed
envelope (no `jsonrpc: '2.0'`, a non-string `method`, non-object `params`) is `INVALID_REQUEST`
(-32600). Otherwise `ContextRPC` asks its `assertMethodServed` hook: `ContextServer` runs the same
gate as dispatch (revision resolution, the revision's `clientMethods`, extension gating) and
`ContextClient` checks the resolved revision's `serverMethods`. A method not served is
`METHOD_NOT_FOUND` (-32601, `Unsupported method: <method>`) -- including a `2025-11-25` request
for `events/*` or `skills/*` -- and a served method whose message fails its schema is
`INVALID_PARAMS` (-32602). Gate errors such as a missing protocol `_meta` keep their own codes.

### Session Elicitation

`ContextHost` and `NodeContextHost` enable elicitation at construction with `elicit: true` or a
host handler. This choice fixes the capabilities of every client the host builds. A
`2025-11-25` client declares `elicitation` in `initialize`. A `2026-07-28` client declares it in
each request's `_meta` client capabilities. A context can opt out with `elicit: false`.
Caller-built clients registered through `registerHostedContext` keep their own capabilities.

The host binds each request to its context key. `handleElicitation` installs one temporary
override, owned by an `AgentSession` when one is attached. The override can answer directly or
call `fallback()` to use the base handler. With `elicit: true` and no base handler, fallback
declines, including before an agent attaches and after it is disposed. `Session` and
`NodeSession` pass `elicit` to hosts they construct. A supplied host owns its configuration.
A call on a `2026-07-28` context can carry its own `elicit` handler (`callTool`,
`callNamespacedTool`, `getPrompt`; `ContextClient` also takes it on `readResource` and
`waitForTask`). It answers that call's MRTR elicitations ahead of the override, with `fallback()`
to the host-wide path. `2025-11-25` reverse RPCs carry no link to their call and stay host-wide.

On `2025-11-25`, a server sends a reverse `elicitation/create` RPC during its tool call. On
`2026-07-28`, it returns an MRTR `input_required` result. The client answers the embedded
`elicitation/create` request and retries the tool call with `inputResponses` and `requestState`.
Handler errors return a reverse RPC error on the older revision. On the newer revision, they
fail the MRTR call locally without sending an input response.

`AgentSession` emits `elicitation-request` followed by `elicitation-response` or
`elicitation-error`, paired by `requestID`. A matching in-flight context tool adds `toolCall`
attribution and sends those events through its run channel. The channel yields the request
before awaiting the application answer. A per-tool settlement barrier emits every elicitation
terminal event before the tool terminal event. Run, tool, stream-abandonment and disposal
cancellation abort pending answers. Unattributed requests reach `onEvent` only.

`@mokei/host`, `@mokei/session` and `@mokei/context-server` remain Node-free. Stdio support
lives in `@mokei/host-node` and `@mokei/session-node`. URL-mode requests reach the handler.
When a `2025-11-25` server sends `notifications/elicitation/complete`, the host emits
`elicitation:complete` and an `AgentSession` emits `elicitation-complete`, to `onEvent` only.

`@mokei/host-desktop` provides a Node-only `HostElicitHandler`, `createDesktopElicitHandler`. In
`dialog` mode it answers each form with native dialogs (`alerter` or `osascript` on macOS, `zenity`
on Linux), one dialog at a time, within a 90-second budget that ends as `cancel`. In `inbox` mode
it adds the request to a `createInputInbox` inbox as a pending entry, sends a generic notification
and returns when the application answers, declines, cancels or prompts the entry through its own
registered answer surface. An aborted handler signal removes the entry. The inbox is in-process
and single-user. After a restart, waiting on the task again re-adds the entry.
`createDesktopTools` adds `notify` and `ask_user` local tools.

On `2026-07-28` the HTTP client encodes the `Mcp-Method`, `Mcp-Name` and `Mcp-Param-*` request
headers (SEP-2243). The `Mcp-Param-*` set comes from the `x-mcp-header` annotations the transport
caches per tool from `tools/list`, so a peer that changes a tool's schema afterwards leaves that
cache stale. The transport recovers on its own: a `tools/call` rejected with `-32020` naming an
`Mcp-Param-*` header triggers its own `tools/list` to refresh the annotations, and the call is
re-sent once if the header set changed. Callers see an ordinary successful call, at the cost of up
to two extra round trips. The HTTP server checks `MCP-Protocol-Version`, `Mcp-Method` and
`Mcp-Name` against the body of every `2026-07-28` POST (`validateStandardHeaders`). It requires
them on requests, and rejects a missing or disagreeing header with `400` and `-32020`. Both sides
read the method-to-field table from `MCP_NAME_HEADER_SOURCE` in `@mokei/context-protocol`. On a
`tools/call` the server also checks each `Mcp-Param-*` header against the tool's `x-mcp-header`
annotations (`validateParamHeaders`, through `ContextServer.toolInputSchema` and the shared
`collectHeaderAnnotations`), before the scope check. A mismatch there names the `Mcp-Param-*`
header, so a mokei client with a stale schema refreshes and retries against a mokei server too.
The refresh reads a JSON or an SSE answer. Conformance of the encoder, and the retry itself,
are also covered by SDK interop tests.

### MCP Tasks

The `io.modelcontextprotocol/tasks` extension is available on `2026-07-28` when a server receives
a `TaskManager`. The application owns that manager and its store. A memory store is the default.
Applications that need tasks to survive restarts provide a persistent `TaskStore`.

The client must opt in: `ContextClient` declares the extension only with `tasks: true`
(`ContextHost`, `NodeContextHost`, `createHostedContext`, `Session` and `NodeSession` forward the
same param). Without it the client refuses `client.tasks.*`, `waitForTask` and listening with
`taskIds` locally with `MethodNotInRevisionError` (its hint names the extension), and the server rejects task methods with a
missing-required-client-capability error.

The manager owns task records, detached workers, cancellation signals and expiry. Its store uses
revision-based compare-and-swap (CAS): a write based on a stale revision conflicts, and the manager
re-reads and retries so concurrent status changes and partial input responses are preserved.
Terminal transitions are first-writer-wins.

Each task record keeps every input request it has made in `inputs`, ordered by increasing `id`.
An entry holds its requests, its responses and, once settled, an `outcome` of `answered` or
`withdrawn`. A request is open when the task status is `input_required` and the latest entry has
no outcome. Four transitions change it, each a single CAS write: ask appends an entry and sets
`input_required`. Answer adds a response and, with the last key, sets `answered` and `working`.
Withdraw sets `withdrawn` and `working`. A terminal status ends an open request. A settled entry
never changes, and keys are never reused. Waiters register a listener, then read the record, and
resolve only from committed records, so a late or reordered notification cannot change the
result. Expiry deletes the record and notifies the waiters, which fail.

Create the manager once for the lifetime of the application. For stdio, pass it to the process's
`ContextServer`. For stateless `2026-07-28` Streamable HTTP, pass it to `serveHTTP` and use the
`tasks` value supplied to each `createServer` callback. HTTP creates a short-lived server per
request, so the shared manager keeps task workers and state alive after a response ends. The
application disposes the manager.
After a restart with persistent storage, call `await tasks.recover(tools)` before accepting
requests, using the same tool definitions as the server.

Tool handlers start detached work with `req.task.run(work)`, which resolves to the task creation
result. The `work` callback receives the task handle, which exposes status updates, cancellation
and input requests. A task created with verified HTTP authorisation
is bound to the token's issuer, subject and scopes. Later requests must have the same issuer and
subject, with scopes that include the recorded scopes. Unauthenticated tasks are ownerless and
use their task ID as a bearer secret. Missing, expired, inaccessible and unrecovered tasks all
return `Task not found`.

On the client, `callTool` waits for a task automatically and returns its final tool result. Pass
`task: 'handle'` to receive the task creation result instead. Then use `client.tasks.wait(taskId)`
to wait explicitly or `client.tasks.get(taskId)` to inspect its current state. Waiting listens for
task notifications and falls back to polling when a listen is unavailable.
When a waited request is withdrawn, the signal passed to the input handler aborts with
`TaskInputWithdrawnError`. A subscribed wait still checks a finite task TTL and fails with
`TaskExpiredError` once the task is gone. Public task snapshots list only unanswered input keys.

### Extensions

MCP extensions are described by a built-in registry in `packages/context-protocol/src/extensions.ts`
(`EXTENSIONS`; entries: `TASKS`, `SKILLS`). An `ExtensionDefinition` names its id, an optional
`revision`, the protocol versions it is advertised on, and the client and server methods it owns.
There is no runtime registration. The server gates a request for an extension method on the
client's declared capabilities. `readExtension` returns a peer's settings, or `null` when the
extension is not declared or the declared `revision` differs from the definition's, so an unknown
revision counts as unsupported.

Extensions are advertised per revision: in `initialize` on `2025-11-25` and in `server/discover`
on `2026-07-28`, only for definitions that list that revision.
`ContextClient.getServerExtension(definition)` reads what the server declared.

An `ExtensionDefinition` also has a `clientDeclaration`: absent means `'required'` (as for `TASKS`,
the client must declare the extension to call its methods); `'none'` means it need not. `SKILLS`
uses `'none'`, so the server never gates `skills/*` on a client capability. `ContextClient` still
opts in locally with `extensions: [SKILLS]`.

Extension packages: an extension's code lives outside the core packages, as `extension-<name>`
(shared helpers) plus `-server`, `-client` and, where it needs the filesystem, `-node`. They plug in
through `@internal` hooks: `ServerConfig.extensions` and `ClientParams.extensions` (the only public
surface), with the server-side `ServerExtension` (method handlers, resource provider, capabilities,
cache hints, scopes) and client-side helpers kept internal. Wire schemas and the registry entry stay
in `context-protocol`.

Skills (`io.modelcontextprotocol/skills`) are on `2026-07-28` only, in the `extension-skills*`
packages. `context-protocol` holds the schemas and the `SKILLS` entry. `extension-skills` holds the
format helpers (names, `skill://` URIs, frontmatter parsing, digests). `extension-skills-server`
builds a portable `SkillCatalog` (`createSkillCatalog`) served by `skillsServerExtension(catalog)`
in the `ContextServer` `extensions` option; `extension-skills-node` loads one from disk
(`loadSkillCatalog`). `extension-skills-client` wraps a `ContextClient` built with
`extensions: [SKILLS]` in `createSkillsClient`, exposing `listSkills`, `getSkill`,
`readResourceDirectory` and `readSkillFile`; the last verifies each file against the entry the
caller holds (listed URI, size, SHA-256 digest, frontmatter) and throws `SkillVerificationError`
otherwise. Nothing reads files eagerly.

### HTTP Authorisation

`@mokei/http-client` provides OAuth 2.1 client middleware through `createOAuthMiddleware` and
`TokenStore` (`createMemoryTokenStore`), including protected-resource metadata discovery, PKCE and
token refresh, plus `revokeTokens` (RFC 7009). PKCE, `state`, the authorisation URL, token
requests and metadata GETs come from `@kokuin/oauth`. The interactive handler waits outside the
request timeout, under `authorizationTimeout`; each network call keeps the timeout through an
internal `RequestInit` tag. Credentialed requests never follow redirects. `HTTPTransport`,
`addHTTPContext` and `createOAuthMiddleware` take a `@sozai/runtime` `Runtime` for `fetch` and
random values (React Native). `@mokei/host-node` adds
`createNodeOAuthMiddleware`, `createLoopbackAuthorizationHandler` and two persistent stores:
`createFileTokenStore` (a JSON file) and `createKeychainTokenStore` (the OS keychain through
`@napi-rs/keyring`, loaded only when used). The keychain store has no locking of its own, so
writes hold a lock file in mokei's state directory. That is the same `@sozai/lock` lock the file store
uses, and it never takes a lock from a holder whose process is provably alive.
That keeps refreshes exclusive across processes. For machine clients,
`createClientCredentialsMiddleware` runs the OAuth client credentials grant with a `private_key_jwt`
assertion signed through a `ClientAssertionSigner`, pinned to one issuer, with tokens stored apart
from authorisation-code tokens (`clientCredentialsStoreKey`). `createHTTPClient` and
`addHTTPContext` accept `clientCredentials` to build it and declare the
`io.modelcontextprotocol/oauth-client-credentials` extension (`oauthClientCredentials` on
`ContextClient` and `ContextServer`); the host builds the middleware once, so reconnects share its
store. The assertion helpers come from `@kokuin/oauth` and need version 0.7.7 or later.
`Session.addHTTPContext` accepts HTTP contexts.
The CLI's `/context add-http` command accepts `--oauth-client-id`, `--oauth-resource`,
`--oauth-scope`, and either `--oauth-tokens <path>` or `--oauth-keychain`. Persistence stays
opt-in. `mokei auth list` and `mokei auth logout <resource>` read the same stores, and logout
revokes before deleting. Tokens are held by each process, not by a daemon: no daemon opens HTTP
contexts.

On the server, `@mokei/http-server` builds on `@sozai/http-server` and provides `serveHTTP` and
`mcpPlugin`. OAuth resource protection, metadata and token verification come from
`@teikyo/oauth`; verified identity is available to task handlers for owner binding.

Scopes work at two levels. The server-wide `requiredScopes` are checked by the `@teikyo/oauth`
bearer gate in front of the route. Per-entry scopes (`createTool({ scopes })`,
`createPrompt({ scopes })` and `ResourceDefinitions.scopes`, a list or a function of the URI) are
checked inside `createHTTPHandler` on `tools/call`, `prompts/get` and `resources/read`, after the
body is parsed and before dispatch, through `ContextServer.requiredScopes(request)`. On
`2025-11-25` the session server is asked before the request is queued. On `2026-07-28` the
per-POST server is asked through `runStatelessExchange`'s `authorize` hook, after the standard
headers have been validated. A token missing the scopes gets `403` with
`WWW-Authenticate: Bearer error="insufficient_scope", scope=<server-wide + entry scopes>` and a
JSON-RPC error body. `ContextServer` enforces the same scopes itself whenever a request carries
auth. `tools/list` and `prompts/list` advertise them under `_meta['dev.mokei/scopes']` and are
never filtered by the caller's scopes, so step-up can unlock any entry. The client middleware steps up on that `403`: it re-authorises for the
union of configured, held and challenged scopes, then retries once. It records
`StoredTokens.requestedScopes` so refreshes keep the wider set.

### Context reconnect

`reconnect?: boolean | ReconnectOptions` on `add*Context` (and the `Session` equivalents) opts a
context in; off keeps today's behaviour, except HTTP and direct contexts now emit `context:added`.
Defaults: `maxAttempts` 5, `initialDelayMs` 250, `maxDelayMs` 5 000 (doubling, full jitter),
`gateTimeoutMs` 10 000. Stdio contexts take `LocalReconnectOptions` with `respawn`, which may
return new spawn params or `false`; a `ReconnectDeclinedError` from the factory gives up at once.

A `ReconnectController` per registration arms only when `setup()` commits tools on a still-current
registration. Loss is classified only from the `TRANSPORT_FAILURE` brand (read with
`transportFailureOf`, exported from `@mokei/context-client` and re-exported by
`@mokei/http-client`), `TransportClosedError` and transport or stdio events, never from message
text. `HTTPTransport` fires `connectionEvents` for `failed`, `session-expired` and `stream-refused`.
Only the first two indicate connection loss. After a refusal, a successful non-handshake POST
retries the notification GET at most once every 30 seconds. A new handshake resets this limit
and replaces the stream after `notifications/initialized`.
`dispose({ terminateSession })` sends the session `DELETE` by default; the host passes
`{ terminateSession: false }` only when the loss is a session expiry, since the server already
dropped the session. Every async step
re-checks ownership (registration current, captured client current, generation unchanged) after
each await; a step that lost ownership disposes what it built and publishes nothing.

While a reconnect runs, host calls wait at a gate (`gateTimeoutMs`) and fail with
`ContextUnavailableError`. When the reconnect ends for good, waiting calls reject with
`ContextUnavailableError` whose `cause` is the terminal error (`ReconnectExhaustedError`, or
`AuthRequiredError`), and that terminal error is what `context:failed` carries.
`callNamespacedTool` turns `ContextUnavailableError` into an error tool result. Events:
`context:reconnecting`, `context:reconnected`, `tools:changed` when the tool list differs, and
terminally `context:failed` once then `context:removed` once. A client captured before a reconnect
is stale and not gated; `getContext(key).client` is always current. Tasks in flight reject with
`TaskInterruptedError`.

The host records desired resource subscriptions (`subscribeResource`, `unsubscribeResource`) and
restores them one at a time on the new client after the gate opens. A URI the server refuses, or
whose server lacks `resources.subscribe`, is dropped with `resource:subscription-lost`.
Reconnect attempts, restoration requests and lost-generation teardown are non-interactive: no
`handler.authorize` and no scope step-up, so a server that needs sign-in ends the reconnect with
`context:failed` (`AuthRequiredError`). The CLI chat prints notices for reconnecting, reconnected,
failed and lost-subscription events.

---

## API Conventions

### Single Parameters Object
- Every public method takes exactly one parameters object -- no positional arguments
- Transport options are folded into that object: `signal` (abort) and `timeout` (reject with
  `RequestTimeoutError`), plus `maxPages` on the paginated `list*` methods
- Handler callbacks follow the same rule: client `elicit`/`createMessage` receive
  `{ params, signal }`, `listRoots` receives `{ signal }`, a `createTool` handler and a local
  tool's `execute` both receive `{ input, signal }` (the handler also gets `client` and
  `progress`), and `ToolApprovalFn` receives `{ toolCall, iteration, history, tool, signal }`
- **A call carries `arguments`. A handler receives `input`.** `arguments` is MCP's wire field
  (`tools/call`, `prompts/get`) and stays that way on every *call* -- `callTool({ name,
  arguments })`. What a *handler* is given is named `input`, because that is what its
  `inputSchema` describes, and because `arguments` is a reserved binding name in strict mode:
  `({ arguments }) => ...` is a SyntaxError in an ES module, so the field could never be
  destructured. `ContextServer` converts at the dispatch seam.
- Local tools run in-process, so `callLocalTool` takes `signal` but no `timeout`
- `ContextRPC.request(method, params, options)` and `.notify(method, params)` stay positional:
  they are the wire boundary, and `splitRequestOptions` separates wire params from local
  transport options before reaching them

---

## Feature Map

| Feature | Package | Entry point |
|---------|---------|-------------|
| Stdio server and spawned contexts | `@mokei/context-server-node`, `@mokei/host-node`, `@mokei/session-node` | `serveProcess`, `NodeContextHost.addLocalContext`, `NodeSession.addContext` |
| Streamable HTTP | `@mokei/http-client`, `@mokei/http-server`, `@mokei/host` | `HTTPTransport`, `serveHTTP`, `ContextHost.addHTTPContext` |
| OAuth 2.1 | `@mokei/http-client`, `@mokei/host-node`, `@teikyo/oauth` | `createOAuthMiddleware`, `createNodeOAuthMiddleware`, `oauthResourcePlugin` |
| Revisions and negotiation | `@mokei/context-protocol`, `@mokei/context-client` | `PROTOCOLS`, `ContextClient` `protocolVersion: 'auto'` |
| MRTR | `@mokei/context-client`, `@mokei/context-server` | `runInputRequiredFlow`, `inputRequired` |
| Subscriptions | `@mokei/context-client`, `@mokei/context-server`, `@mokei/http-server` | `SubscriptionDriver`, `createSubscriptionHub`, `runSubscriptionExchange` |
| MCP Tasks | `@mokei/context-client`, `@mokei/context-server`, `@mokei/http-server` | `createTaskManager`, `TaskStore`, `ContextClient.tasks` |
| MCP Skills extension | `@mokei/extension-skills`, `@mokei/extension-skills-server`, `@mokei/extension-skills-node`, `@mokei/extension-skills-client` | `createSkillCatalog`, `skillsServerExtension`, `loadSkillCatalog`, `createSkillsClient` |
| Tool namespacing and per-context tool switches | `@mokei/host` | `ContextHost.callNamespacedTool`, `enableContextTools`, `disableContextTools` |
| Local tools | `@mokei/host` | `ContextHost.callLocalTool`, `packages/host/src/local-tools.ts` |
| Chat and agent loop | `@mokei/session`, `@mokei/session-node` | Portable `Session` and `AgentSession`. Node stdio `NodeSession.addContext` |
| Provider abstraction and adapters | `@mokei/model-provider`, `@mokei/{openai,anthropic,ollama,llama}-provider` | `ModelProvider`, each provider package's `src/index.ts` |
| System One classification | `@mokei/system-one-client`, `@mokei/mcp-system-one` | `HTTPSystemOneBackend`, `createSystemOneTools` |
| Desktop elicitation and input inbox | `@mokei/host-desktop` | `createDesktopElicitHandler`, `createInputInbox`, `createDesktopTools` |
| Decision flows as MCP tasks | `@mokei/decision-flow`, `@mokei/decision-flow-server` | `createDecisionFlowGraph`, `addDecisionFlow`, `createDecisionFlowServer` |
| App configuration, database and telemetry | `@mokei/app-node` | `loadMokeiConfig`, `openMokeiDatabase`, `setupMokeiTelemetry` |
| Durable flow stores and service | `@mokei/flow-host-node` | `flowStoreDefinitions`, `getFlowRunStore`, `getFlowTaskStore`, `createFlowTraceStore`, `createFlowService` |
| Flow configuration and retention | `@mokei/flow-host-node` | `loadFlowConfig`, `loadFlowDirs`, `startRetention` |
| Shared daemon flow service | `@mokei/flow-host-node`, `@mokei/host-node`, `mokei` | `createFlowService`, `createFlowHandlers`, `serveHostDaemon`, CLI `daemon-entry.js` |
| Portable trace capture and pruning | `@mokei/flow-host` | `TraceStore`, `createMemoryTraceStore`, `pruneRuns` |
| Flow control contract, wait helpers and MCP facade | `@mokei/flow-client` | `FlowControl`, `createRemoteFlowControl`, `waitForRun`, `createFlowControlServer` |
| In-process flow control | `@mokei/flow-host` | `createLocalFlowControl` |
| CLI | `mokei` | `packages/cli/src/program.ts`, `packages/cli/src/commands/{daemon,flows,runs,inbox}.ts` |
| Monitor | `@mokei/host-monitor`, `monitor` | `packages/host-monitor/src/index.ts`, `monitor/src/main.tsx` |

`@mokei/session` uses `ContextHost` and is React Native / Metro-safe. `@mokei/session-node`
extends it with `NodeSession` and `NodeContextHost` for stdio contexts.

---

## Package Structure

```
packages/
+-- context-protocol/     # MCP protocol definitions and types
+-- context-rpc/          # JSON-RPC implementation
+-- context-server/       # MCP server implementation (RN/Metro-safe)
+-- context-server-node/  # Node stdio entry for context-server (serveProcess)
+-- context-client/       # MCP client implementation
+-- extension-skills/     # Skills extension format helpers (names, URIs, frontmatter, digests)
+-- extension-skills-server/ # Skills extension server support (catalog, skillsServerExtension)
+-- extension-skills-node/ # Node loader for skill catalogs (loadSkillCatalog)
+-- extension-skills-client/ # Skills extension client support (createSkillsClient)
+-- host/                 # Multi-context orchestrator (RN/Metro-safe)
+-- host-node/            # Node stdio + generic daemon composition for host
+-- host-desktop/         # Desktop dialogs, notifications and input inbox (Node-only)
+-- host-protocol/        # Portable host, flow, run and inbox wire schemas
+-- host-monitor/         # Monitor UI for host contexts
+-- http-client/          # Streamable HTTP, OAuth 2.1 client middleware, x-mcp-header encoding
+-- http-server/          # sozai HTTP server plugin, serveHTTP, stateless + subscription exchanges
+-- session/              # Portable high-level chat + MCP abstraction
+-- session-node/         # Node stdio session entry
+-- decision-flow/       # System One decide nodes for flow-graph
+-- decision-flow-server/ # MCP task server and Session wiring for decision flows
+-- flow-host/            # Portable flow run lifecycle, approval queue, inbox and recovery
+-- app-node/             # Node app configuration, shared hozon database and telemetry
+-- flow-host-node/       # Node-only shared flow service, handlers and flow stores
+-- flow-client/          # Portable FlowControl contract, daemon adapter, wait helpers, flow MCP server
+-- model-provider/       # Provider interface definitions
+-- openai-provider/      # OpenAI integration
+-- anthropic-provider/   # Anthropic Claude integration
+-- ollama-provider/      # Ollama integration
+-- llama-provider/       # Local GGUF inference via node-llama-cpp
+-- system-one-client/    # System One HTTP backend for laya-serve or hosted classification
+-- logger/               # Shared logger utility
+-- cli/                  # mokei CLI commands + composed daemon application entry
```

`@mokei/host`, `@mokei/context-server`, `@mokei/session` and `@mokei/flow-host` are Node-free so they bundle under React Native /
Metro. Node-only entry points live in the `-node` packages: `serveProcess` is in
`@mokei/context-server-node`, and `addLocalContext` (now a method on `NodeContextHost`),
`spawnHostedContext`, `createClient`, `runDaemon` and `ProxyHost` are in `@mokei/host-node`.
`NodeSession.addContext` and its Node-typed `contextHost` are in `@mokei/session-node`.
`@mokei/host-desktop` is Node-only too: it spawns desktop dialog and notification commands through `execa` (no shell).
File names use kebab-case throughout, except React component files (PascalCase, `ChatApp.tsx`) and React hook files (camelCase, `useSession.ts`).
`HTTPSystemOneBackend` speaks to a `laya-serve` sidecar or the hosted TypeSafe API (see
`docs/reference/system-one-sidecar.md`). The bundled System One MCP server exposes a single `predict` tool.

Other workspaces:

```
mcp-servers/fetch/        # published MCP server: HTTP fetch
mcp-servers/sqlite/       # published MCP server: SQLite access
mcp-servers/system-one/   # published MCP server: System One classification
integration-tests/        # cross-package + official SDK interop suites (private)
monitor/                  # monitor UI frontend (private)
website/                  # documentation site (private)
```

---

## Where to Find Things

| Looking for... | Location |
|----------------|----------|
| Protocol types | `packages/context-protocol/src/` |
| Protocol revisions | `packages/context-protocol/src/versions/` |
| Server creation | `packages/context-server/src/` |
| Client implementation | `packages/context-client/src/` |
| Flow runtime | `packages/flow-host/src/` |
| App configuration, database and telemetry | `packages/app-node/src/` |
| Flow stores, configuration and retention | `packages/flow-host-node/src/{stores,run-store,task-store,trace-store,config,flow-dirs,retention}.ts` |
| Portable trace storage and pruning | `packages/flow-host/src/{trace-store,prune-runs}.ts` |
| Flow control and MCP facade | `packages/flow-client/src/` |
| Flow CLI commands | `packages/cli/src/commands/{daemon,flows,runs,inbox}.ts`, `packages/cli/src/run-follow.tsx`, `packages/cli/src/prompts/` |
| Host orchestration | `packages/host/src/` |
| HTTP transports and OAuth | `packages/http-client/src/oauth/`, `packages/host-node/src/oauth/`, `@teikyo/oauth` |
| MRTR and subscriptions | `packages/context-client/src/{mrtr,subscriptions}.ts`, `packages/context-server/src/{mrtr,subscriptions}.ts` |
| Session/Agent | `packages/session/src/`, `packages/session-node/src/` |
| System One | `packages/system-one-client/src/`, `mcp-servers/system-one/`. See `docs/reference/system-one-sidecar.md` |
| Bundled MCP servers | `mcp-servers/*/`, development config `mcp-servers/config.json` |
| Provider interface | `packages/model-provider/src/` |
| CLI commands | `packages/cli/src/commands/` |
| Package tests, where present | `packages/*/test/` (not every package has tests) |
| Integration tests | `integration-tests/` |
| SDK interop harness | `integration-tests/support/interop/` |

---

## Flow runtime

`@mokei/flow-host` exports `createFlowHost({ session, flows, predictor, approval, runStore, taskStore })`.
It registers decision flows on the session and requires elicitation support.
The runtime owns run IDs, approval plans, task watching, input reconciliation and tracing.
Memory run and task stores are the defaults. Injected stores allow recovery when a host is recreated.

`start` accepts a registered flow ID or an inline definition. Allowlisted tool plans launch immediately.
Other plans produce an `awaiting_approval` run and an approval inbox item. Approval re-authorises the plan before minting a single-use grant.
`get`, `list` and `cancel` expose run snapshots. States are `awaiting_approval`, `denied`, `working`, `input_required`, `completed`, `failed` and `cancelled`.

The inbox exposes `list`, `get`, `answer`, `decline` and `cancel` for approval and form input items.
Events are `run:state`, `inbox:added` and `inbox:settled`.
Successful runs expose outcome, output and MCP content. Failed runs expose a typed error with an optional code.
With an OpenTelemetry SDK, runs carry a `traceID` and an `invoke_workflow` span.

### Unified traces

Flows, steps, GenAI calls and MCP traffic use one OpenTelemetry trace model, following the GenAI and MCP
semantic conventions (schema `https://opentelemetry.io/schemas/gen-ai-dev/1.42.0-dev`, status development).
`mokei.kind` identifies each span for monitor icons and filters. Attribute keys mokei invents use the
`mokei.` prefix; `_meta` keys use `dev.mokei/`. Successful spans leave status `UNSET`; failures set `ERROR`
with `error.type`.

| Span name | `mokei.kind` | Producer | Parent |
|---|---|---|---|
| `mcp.context` | `context` | `ContextHost` or daemon `spawn` handler | Root of a new trace |
| `<method> [target]` (target: tool or prompt name) | `mcp` | In-process `ContextClient` or daemon `spawn` proxy | Active span or context span |
| `invoke_workflow {flowID}` | `flow` | `flow-host` (resumed runs: new segment) | Root / previous run span |
| `predict {model}` | `step` | `decision-flow` System One call | Run span |
| `chat {model}` | -- | `Session` inference, any provider | Active span |
| `invoke_agent {name}` | -- | `AgentSession` | Active span |
| `execute_tool {name}` | -- | `local:` tools; MCP `tools/call` spans carry `gen_ai.operation.name=execute_tool` instead | Agent / active span |

Providers describe themselves through `ModelProvider.telemetry` (`openai`, `anthropic`, `ollama`,
`llama.cpp`) and `Session` creates the inference span, so `@mokei/model-provider` stays free of
OpenTelemetry. A chat retry is a `mokei.retry` event on the inference span, and a final
`ProviderError` sets `error.type` to its kind. Flow runs carry `mokei.run.id`, `mokei.flow.id`, `mokei.run.label` and `mokei.run.state`
(renamed from `run.*`/`flow.id`; stored traces are not migrated). MCP spans use `network.transport`
(`pipe` or `tcp`), `server.address`/`server.port` and `rpc.response.status_code`; contexts record
`mokei.server.name`; the `mcp.response` event attribute is `mokei.mcp.response`.

Incoming MCP span parenting is set by `tracing.parentFrom`: `'context'` (default) parents spans on the
context span, one trace per context; `'meta'` follows the spec, parenting on the `_meta` trace context and
linking the context span.

Metrics go through `@opentelemetry/api` meters and are exported only when OTLP is configured; the local
recorder stays spans-only. MCP: `mcp.client.operation.duration`, `mcp.server.operation.duration`,
`mcp.client.session.duration`. GenAI: `gen_ai.client.inference.{duration,time_to_first_chunk,time_per_output_chunk}`,
`gen_ai.client.inference.usage.*_tokens`, `gen_ai.client.inference.operation.{input,output}_tokens`,
`gen_ai.execute_tool.duration`, `gen_ai.client.operation.duration`,
`gen_ai.invoke_agent.{duration,inference_calls,tool_calls}`, `gen_ai.invoke_workflow.duration`.

MCP request spans have two producers. In-process `ContextClient` exchanges create spans at the
request seam. The daemon's `spawn` proxy correlates requests and responses for proxied contexts.
Hosted contexts have an `mcp.context` lifetime span, and a flow tool call is linked to its context
trace. Notifications are traced log records on the context span.

Payload capture defaults to 65536 bytes and can be disabled or given another byte cap through
`tracing.payloads`. `'never'` records no payloads and no error message text (only error codes
and types), and the environment variable below cannot override it. Redaction runs before every observation sink: local storage, live events,
and OTLP export. Secret-like object keys are replaced with
`[redacted]`; `_meta` retains only `traceparent` and `dev.mokei/flow-run`. Capture limits mark
truncated payloads, and the forwarded MCP traffic is not modified.

GenAI content attributes (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`,
`gen_ai.tool.definitions`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`,
`gen_ai.prompt.variable.<name>`) use the same gate. They are captured when `payloads` is on or a byte cap;
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` enables them with the default cap when `payloads`
is unset or `off`. The variable also enables raw MCP payload capture (`mokei.mcp.request` and
`mokei.mcp.response`), redacted and capped the same way. Key redaction and the byte cap apply to every
content attribute, except `gen_ai.tool.definitions`, which is a schema and only gets the cap. Any truncated
content attribute sets `mokei.payload.truncated` on its span. The daemon no longer sends raw MCP
messages as `context:message` events: proxied traffic reaches subscribers only as trace spans.

A proxied request whose `_meta` carries a valid W3C `traceparent` is traced by its caller as well. The
proxy span then sets `mokei.mcp.proxied` and records no `mcp.client.operation.duration` or
`mcp.server.operation.duration` point; untraced requests are unchanged. Context spans carry
`mokei.context.transport` (`direct`, `stdio` or `http`), and the monitor shows `direct` as `in-process`.

Each MRTR wire round keeps its own span. A round that suspends (`input_required`) sets `mokei.mcp.round`
and no `gen_ai.operation.name`; the final round sets both, with `gen_ai.operation.name` `execute_tool`.
On `tools/call` spans the operation name is set at settle, not at span start. Single-round calls are
unchanged. A call that fails between rounds emits one `INTERNAL` `execute_tool {tool}` span with
`error.type`, linked to the first round. Proxy spans follow the same `input_required` rule but carry no
round.

MRTR rounds apply to `tools/call`, `prompts/get` and `resources/read`. The `mcp.*.operation.duration`
metric points keep `gen_ai.operation.name = execute_tool` for every `tools/call` wire request, suspended
rounds included. A traced caller's call through the daemon still yields two `execute_tool` spans (caller
and proxy); span-based counts should exclude `mokei.mcp.proxied = true`.

`Session` inference spans end as `cancelled` when the request signal aborts, with metrics recorded. If the
stream is garbage-collected while open, the span ends with `error.type=_OTHER` and message
`stream abandoned`, with no metrics.

`@mokei/app-node`'s `LocalTraceRecorder` is the single owner of local span, log and summary
persistence and live trace delivery. It queues writes synchronously, then flushes spans, logs and
changed summaries in one database transaction. Its bounded queue retries failed batches and
reports dropped data in trace summaries and daemon info. On startup it marks previously active
traces interrupted before flow recovery; resumed runs reactivate their trace.

The database uses the Hozon log and telemetry store definitions directly.
Hozon decodes the stores' `data` columns as JSON. Nested strings remain unchanged, including JSON-looking strings in attributes and log properties.

The `traces` store is the trace index, with one summary per trace. It tracks root and active
segment IDs, kind, name, outcome, time range, selected flow/context attributes, span and error
counts, dropped count and revision. Its reader decodes the `attributes` JSON column once, preserving nested strings.
The summary attributes are `mokei.run.id`, `mokei.flow.id`, `mokei.context.id`, `mokei.server.name`
and `label`. The recorder holds open spans live, not as start-time copies. Attributes set after
start, such as a context's `mokei.server.name` (set by `ContextHost`, `ContextClient` or the daemon
proxy once the server names itself), reach summaries on the next flush tick and reach open-span
snapshots at once. The monitor titles a context row by its server name.

The same store keeps a `trace_calls` index, one row per span that calls into another trace (a span
carrying `mokei.context.trace_id`, such as a flow's tool call into a context). It is written in
the span's flush transaction, and pruned with either end's trace.
`traces.list` filters and pages newest-first summaries;
`traces.get` returns a summary, ended and open spans, logs, and `calls` into the trace (newest
first, capped at 200, `callsTruncated`). `traces.logs` pages a trace's logs newest first,
optionally for one span or before a time, with a cursor; the monitor uses it for "Load older
logs". The daemon merges recorder memory with persisted data so unflushed spans, calls and logs
remain readable.

When the hydration limit drops a child-only summary delta, the recorder looks the trace up. An
indexed trace counts in `lostSummaryCount`; a trace the index does not hold is unrooted, and
nothing was lost. When hydration fails for good, a delta that held child spans counts as lost,
because the trace cannot be verified. `runs.trace` remains as a
deprecated adapter with its legacy response shape.

The host `events` stream sends `span:start`, `span:end`, `log` and `trace:summary` live events.
It takes `{ types? }`: the daemon then subscribes only to those types, so nobody pays for
unrequested span and log events. `flow-client` asks for its three flow event types. Enkaku 0.22
requires `prm` once a procedure declares a param, so every caller sends one (`{}` for all events),
and a CLI and a daemon from releases on either side of this change cannot share an `events`
stream.
Each subscriber is bounded to 2000 pending writes, measured through the Enkaku handler writable.
Enkaku's default stream high water mark of 1 propagates transport backpressure to that writable.
When another event arrives at the bound, the daemon ends that subscriber's stream.
Clients reconnect and reconcile from trace queries.
The monitor owns one host connection, displays the Traces page, and discards live trace state on
reconnect before querying again. The Runs routes redirect to trace views.

`dispose` suspends watching and flow work for recovery. Callers cancel runs explicitly when shutdown should stop them.
Recovered tasks retain their request trace context. Input requested by sibling tools still uses the session's elicitation handler.

`@mokei/flow-host` defines portable JSON store contracts, including `TraceStore` and `createMemoryTraceStore`.
The daemon captures spans and correlated logs through `LocalTraceRecorder`, with setup owned by `@mokei/app-node`.
Each new run owns a trace. Recovery retains its stored trace context. The unified trace recorder,
trace index and live events are described in [Unified traces](#unified-traces).

`@mokei/app-node` owns app configuration, telemetry and the one `HozonDB` (`mokei.db`) opened for the daemon. `MOKEI_DATABASE_PATH` overrides the default path. Flow runs and tasks register their hozon stores in this shared database; flow-host-node does not open a database or install telemetry. The daemon reads `mokei.json` for logging and tracing, and `flows.json` for flow configuration. Configuration changes apply on restart. Telemetry captures local spans and correlated logs; sibling-process telemetry is not ingested locally. Shutdown disposes the flow service, drains telemetry, then closes the database. See the [app foundation guide](../../packages/app-node/README.md) and [flow service guide](../../packages/flow-host-node/README.md).

### Composed flow daemon

The CLI owns `mokei/lib/daemon-entry.js`, selected by existing proxy and monitor commands when
ensuring a daemon exists. It composes `serveHostDaemon`, one `createFlowService` and native
desktop operations. Host-node accepts injected handlers, an event source, flow status and
shutdown hooks. It keeps shared proxy state and imports no flow or desktop implementation.
`composeHandlers` rejects duplicate procedure registrations. The generic standalone host
entry still works and reports flow services unavailable. `runDaemon({ entry, socketPath? })`
lets custom applications select an executable entry without changing the normal socket default.

`info.flowService` reports `starting`, `ready` or `failed`. Failures carry a public type and
message, with a sanitised configuration or flow file path and issues when available. A rejected
registered flow throws `RegisteredFlowError` (`@mokei/decision-flow-server`), which the service
maps to its file and issue codes; the daemon log keeps the full cause. Proxy serving and monitor
status inspection remain available while flows start or after startup fails. Ready publication
follows initial task and inbox reconciliation for recovered runs, without waiting for their
completion or user answers. Recovery retains run, task, inbox and trace identities. Individual
recovery failures become failed runs. Fatal startup failures clean up partial resources.
Configuration changes and fatal-startup recovery require restart, with no hot reload or retry.
Direct sibling elicitation outside the durable task inbox uses the existing decline fallback.

The portable host protocol exposes `flows.list`, `flows.check`, `runs.start`, `runs.get`,
`runs.list`, `runs.cancel`, `runs.trace` (deprecated), `traces.list`, `traces.get`, `traces.logs`, `inbox.list`, `inbox.get`, `inbox.answer`,
`inbox.decline`, `inbox.cancel` and `inbox.prompt`. Wire snapshots exclude private persistence
metadata and validation functions. Trace reads merge recorder memory and persisted data, and do
not force flushing. A known run without a trace yields empty spans/logs through the deprecated
`runs.trace` adapter. `HostErrors` in `@mokei/host-protocol` defines daemon codes and reasons.
The [flow procedures](../../packages/flow-host-node/README.md#procedures-and-live-events),
[monitor](../../packages/flow-host-node/README.md#monitor-surface) and
[host](../../packages/host-node/README.md) guides list the public pairs.
Flow handlers forward only locally created public HostErrors. Unexpected failures
return `MK01` with `data.reason` set to `INTERNAL_ERROR` and the message `Flow request failed`.
A client rebuilding an error from a reply leaves it private.

The flow client maps connection failures, lost connections and client closure to
`MK09` (`DISCONNECTED`). This local reason lets `waitForRun` resume reads across a
daemon restart without replaying writes. The monitor suggests restarting the daemon
when attachment fails with category `unsupported` or Enkaku reason `INVALID_MESSAGE`.

The session keeps `TOOL_CALL_TIMEOUT` (`MK09`) and `TOOL_CALL_CANCELLED` (`MK10`)
private. The context server uses `TASK_NOT_ACTIVE` (`MK06`) locally for a finished task.
MCP replies retain their JSON-RPC numbers.

Every connection shares the service and event source. `service:status`, `run:state`,
`inbox:added` and `inbox:settled` join existing context events with event IDs and timestamps.
Events provide live changes, without replay. Clients subscribe before querying status, runs
and inbox, buffer events during queries, then re-read affected identifiers to reconcile.
Reconnect repeats this sequence. Stream cancellation cleans up only that subscriber.

Desktop notifications default to `false` through `desktop.notifications` in `flows.json`.
After initial reconciliation, zero pending items send nothing, one sends an approval/input
notification and multiple send one count message, such as `3 pending prompts`. New items notify
individually without input previews. On macOS with `alerter`, clicking a single-item
notification opens that item's monitor inbox page when a monitor is attached, or its desktop
prompt otherwise. Clicking the count message opens `/inbox` when a monitor is attached, or only dismisses it otherwise.
Each item has its own notification group, and settling an item removes its
notification. Clicking an `osascript` notification does not open a prompt. Startup IDs are recorded before delivery so settling
items cannot receive duplicate live notifications. Polling and reconnects never notify.
Restart announces the current pending population again. Delivery failure leaves items pending.
Dialogs require explicit `inbox.prompt`, independently of notification opt-in. Runtime
validation and approval policy govern settlement. Caller cancellation or disconnect releases
prompt ownership while preserving the pending item. Settlement elsewhere rejects late answers.

### Monitor surface and presence

The monitor is an inbox surface beside the native desktop. The daemon tries monitor delivery
before native delivery. Each monitor server registers with `monitor.attach`. Each browser tab
opens `monitor.presence` for that attachment and reports Page Visibility API state, notification
permission and its active inbox item.

The daemon pings a tab before trusting its state. A verified visible tab suppresses native
notifications for new items. If no visible tab answers, a tab with browser notification
permission can receive a notification. Items suppressed while attended are not sent later.
Recovery summaries remain native-only, and the monitor reads pending state when it connects.

Prompts route to a verified visible tab first. A hidden tab can receive a browser notification
that links to the prompt. If the monitor cannot deliver, the daemon tries the native dialog.
The flow host remains the only inbox settler. The monitor uses inbox answer, decline and cancel
procedures. A lost monitor target falls back to the next surface. Ping and delivery
acknowledgements expire after five seconds. Stale replies are ignored, and withdrawals close
deliveries that are no longer needed.

The daemon validates monitor attachment URLs as root-path HTTP loopback URLs. Browser sessions
cannot create attachments. The monitor server reconnects after a daemon restart, closes existing
browser streams and attaches again. Open tabs then reconnect and reconcile current state.
Events remain live without replay. Disabling native notifications does not disable the monitor
surface.

Shutdown closes flow admission and aborts dialogs, waits for admitted operations, stops
retention, suspends stored runs, disconnects siblings, drains telemetry and closes SQLite.
It attempts every cleanup despite failures and prevents late initialisation from publishing
ready. The CLI, MCP and monitor drive the service.

Publication was gated on an
[upstream protocol fix and its adoption](plans/completed/2026-10-05-flow-daemon-milestone.complete.md).
Published `@enkaku/protocol` 0.21.4 replaced the workspace patch, so the gate is satisfied.

Portable `pruneRuns` deletes old terminal runs and their traces and tasks. Active tasks protect their associated runs.
Its final sweep preserves traces referenced by every retained run and removes older orphan spans and logs.
`startRetention` schedules non-overlapping pruning passes and awaits pending pruning when stopped.

### Flow control, CLI and MCP

`@mokei/flow-client` (portable) defines the `FlowControl` interface (flows, runs and inbox operations), the wait
helpers (`runStatus`, `isActionable`, `hasChanged`, `waitForRun`) and `createFlowControlServer(control, options?)`,
an MCP `ServerConfig` with the tools `list_flows`, `check_flow`, `start_flow`, `flow_status`, `wait_flow`,
`list_runs`, `cancel_flow`, `answer_input`, `decline_input` and `prompt_input`.
Two adapters implement `FlowControl`: `createRemoteFlowControl(client)` over the daemon's Enkaku client, and
`createLocalFlowControl(host, extras?)` from `@mokei/flow-host` over an in-process `FlowHost`.

The CLI exposes the daemon and flows through `mokei daemon start|stop|status|restart|logs`,
`mokei flows list|check|mcp`, `mokei runs start|get|list|cancel|trace` (`runs start --wait` follows the run to a
terminal state, answering its inputs and approvals in a terminal) and `mokei inbox list|show|answer|decline|cancel|prompt`. `mokei flows mcp` serves the flow control
MCP server over stdio against the daemon. The repository `.mcp.json` `flow` entry runs it. Inbox dialogs and
notifications come from `@mokei/host-desktop` inside the daemon, so the MCP server and the CLI stay headless.

---

## CLI Commands

```bash
mokei monitor                      # Monitor MCP server contexts
mokei inspect <command> [args...]  # Inspect available tools and prompts
mokei events list|watch ...        # List or watch MCP events (Events extension), JSON lines
mokei proxy <command> [args...]    # Proxy an MCP server through the daemon
mokei chat --provider ollama       # Interactive chat (ollama, openai, anthropic, llama)
mokei chat                         # Interactive chat, pick a provider interactively
```

---

## Integration with External Providers

Mokei supports multiple LLM providers through a unified provider interface:

- **OpenAI** (`packages/openai-provider/`) -- Integration with OpenAI models
- **Anthropic** (`packages/anthropic-provider/`) -- Integration with Anthropic Claude models
- **Ollama** (`packages/ollama-provider/`) -- Integration with locally-running Ollama models
- **Llama** (`packages/llama-provider/`) -- Local GGUF inference via node-llama-cpp

Each provider implements the `ModelProvider` interface defined in `packages/model-provider/`, enabling consistent usage across different LLM backends.

Providers report failures as `ProviderError` (`packages/model-provider/src/errors.ts`), classified
by `kind` with a `retryable` flag; each HTTP provider's `src/errors.ts` reads its own error body
and in-stream error payloads. Chat is not retried in the providers: `Session` wraps every request
in `retryStreamChat` (`packages/model-provider/src/retry.ts`), which retries only before the first
output part, inside the one inference span. Embeddings and model listing retry in ky.
