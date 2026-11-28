# MCP Events: extension packages, core stream hook, CLI consumer

**Date:** 2026-11-28
**Branch:** `feat/mcp-events`
**Backlog source:** item 4 of `docs/agents/plans/backlog/2026-11-25-mcp-extensions.md`

## Intent

Support the MCP Events extension (`io.modelcontextprotocol/events`, Beta, SEP-3415 Final,
revision `2026-07-28` only) end to end:

- A server author can declare event types, emit occurrences, and serve them by poll and push.
- A client can list, poll and stream events, resuming from cursors.
- The CLI consumes events, so the whole path is exercised from a real binary.

Events is the second extension built on the internal extension hooks, after Skills. It is the
first one that needs a long-lived response. So this work also tests whether the hook shape holds
up beyond request/response.

## Goals

- **Core stream hook.** A generic, Web Streams based hook lets an extension method hold its
  response open and push notifications on it. It has a matching client helper. Events uses it
  first, but nothing in it is specific to Events.
- **Per-method cacheability.** An extension can mark individual methods as never cached.
- **Listen filter fields.** An extension can add filter fields to `subscriptions/listen`, echo
  them in the acknowledgement, and fan out its own notifications on listen streams.
- **`@mokei/extension-events-server`:**
  - an event catalog with event types and `emit`;
  - a generic `EventStore` interface;
  - `createMemoryEventStore`, the only backend this round;
  - `eventsServerExtension(catalog)`, serving `events/list`, `events/poll` and `events/stream`,
    plus `notifications/events/list_changed`.
- **`@mokei/extension-events-client`:** `createEventsClient(client)` with `listEvents`, `poll`,
  `stream`, and a resilient `watch` that reconnects, falls back to polling and deduplicates.
- **CLI:** `mokei events list` and `mokei events watch`, printing JSON lines.
- **Transports.** Everything works over stdio and over Streamable HTTP, both stateful and
  stateless. On HTTP, the `Mcp-Name` and `x-mcp-header` headers are mirrored for events methods.

## Non-goals (this round)

- Webhook delivery (`events/subscribe`, `events/unsubscribe`):
  - Standard Webhooks signing;
  - endpoint verification;
  - SSRF protection.
  Later round, mostly in `http-server`.
- Persistent stores. The interface allows them; only the in-memory store ships.
- Events inside `mokei inspect` (TUI) or `mokei chat` (agent wake-up).
- Session, agent and host integration.

## Anti-goals

- Events behaviour in the core packages. Core gains only generic hooks; the extension packages
  hold the Events semantics.
- A second copy of the subscription writer, backpressure or teardown logic. The stream hook
  reuses what `subscriptions/listen` uses.
- Any change in `subscriptions/listen` wire behaviour or in its existing tests.
- Unbounded memory. Every buffer has a bound: the store's retention, stream backpressure, and the
  client's dedup window.
- Treating payloads as trusted. The CLI prints them as data and never interprets them.

## Constraints

- Requires protocol `2026-07-28`. On `2025-11-25`, `events/*` answers `METHOD_NOT_FOUND`.
- Portable packages must stay React Native safe:
  - no `node:` imports;
  - Web Streams only;
  - read through `getReader()`, never `for await` over a `ReadableStream`.
  - Add both new packages to `integration-tests/suites/rn-bundle.test.ts` `PORTABLE`.
- Hook types and client helpers stay `@internal`. The `extensions` options are already public.
- Changesets are patch only.
- `_meta` keys use `dev.mokei/` for anything mokei-specific. Spec keys use their own
  `io.modelcontextprotocol/...` names.
- Error codes from the spec are provisional (−32023 to −32027). Define them once, as named
  constants, so they can be renumbered in one place.
- Package layout follows `extension-<name>-server` and `-client`.

## Approaches considered

1. **Generic stream hook in core (chosen).**
   - The handler calls `request.stream()` and gets a `WritableStream` of notifications, built on
     the existing `SubscriptionWriter` and held-response machinery.
   - The client gets `openStream()`.
   - It is reusable by Apps and later extensions, and it keeps streaming logic in one place.
   - Cost: a careful refactor of what `#listen` uses, without changing listen.
2. **Events in core.**
   - `events/stream` served beside `#listen` in `ContextServer`.
   - Least new interface, but it reverses the extension-packages decision.
3. **Raw internals for extensions.**
   - Expose `_write` and `_holdResponse`, and let the extension build its own writer.
   - Smallest core diff, but it duplicates backpressure, subscription-id stamping and teardown.

The user picked 1 and asked for standard Web Streams APIs.

## Design

### Core: stream hook (`@mokei/context-server`)

`ExtensionHandlerRequest` gains:

```ts
stream(options?: { highWaterMark?: number }): ExtensionStream

type ExtensionStream = {
  /** Notifications to send on this request's exchange, in order. */
  writable: WritableStream<ServerNotification>
  /** Return this from the handler in place of a result body. */
  response: HeldResponse<ServerResult>
}
```

- **Frame stamping.** Every frame gets the revision's notification decoration, plus
  `_meta["io.modelcontextprotocol/subscriptionId"]` set to the request id. This is the same
  stamping `#listen` does today. Extract the decoration into one shared function.
- **`writable.getWriter().close()`.** Flushes queued frames, then writes the terminal result.
  - `request.stream({ result })` takes the terminal body up front. It is wrapped like any core
    result, unlike listen's terminal, which skips `wrapResult`.
  - Events passes `{ resultType: 'complete' }` (SEP-3415 `StreamEventsResult`). Listen's own
    terminal (`{ _meta: { subscriptionId } }`, no `resultType`) is unchanged.
- **`abort(reason)`.** If `reason` is an `RPCError`, the request answers with that error, provided
  no frame has been written yet. After the first frame it tears down abruptly: no terminal is
  written, as on listen's failure path.
- **Client cancel.** Either request abort or `notifications/cancelled` errors the writable and
  aborts the handler's `signal`.
- **Backpressure.** The writable sits over a `SubscriptionWriter`, with the same bound
  semantics as listen: once pending frames reach `maxPendingFrames` (`highWaterMark ??
  DEFAULT_MAX_PENDING_FRAMES`, 256), a `SubscriptionBackpressureError` tears the stream down.
  `writer.ready` and `desiredSize` let producers throttle before that.
- **Sharing with listen.** `#listen` should use the same internal building block (writer, sink,
  teardown, held response) that `request.stream()` uses. Listen's tests must pass unchanged.
- **Graceful shutdown.** Open streams register with the server. On graceful dispose or
  `shutdown()` they flush and write their terminal, alongside listen's `hub.endAllGracefully()`
  in `_beforeTransportClose`, instead of waiting out the held-flush deadline. My call.
- **Streaming methods are declared.** `ServerExtension` gains `streaming?: ReadonlyArray<string>`,
  naming the methods whose handlers call `request.stream()`. `http-server` reads it to route them.
- **HTTP routing and caps.**
  - `context-rpc` already frees the scheduler slot for held responses (`RequestScheduler.detach`).
  - Stateless `http-server` currently runs listen through a dedicated `runSubscriptionExchange`
    with its own `maxSubscriptionExchanges` cap; other POSTs go through `runStatelessExchange`
    under `maxStatelessExchanges`.
  - Generalise the listen branch in `handler.ts` to "held exchange" and route declared streaming
    extension methods through it. They count under the same `maxSubscriptionExchanges` cap and get
    the same close and abort handling, including borrower self-dispose. My call: one cap for all
    long-lived exchanges, so open streams never hold `maxStatelessExchanges` slots and are never
    unbounded.

### Core: per-method cacheability

- `ServerExtension` gains `uncached?: ReadonlyArray<string>`, listing method names that never get
  cache hints. Builder's call: the exact name and shape, for example `cache: false` per method.
- `events/poll` and `events/stream` are uncached. `events/list` stays cacheable.

### Core: listen filter fields

`ServerExtension` gains an optional `listen` contribution:

```ts
listen?: {
  /** Filter keys this extension adds to `subscriptions/listen` (e.g. `eventsListChanged`). */
  filterKeys: ReadonlyArray<string>
}
```

- **Wire schema.** `context-protocol`'s `SubscriptionFilter` schema gains `eventsListChanged?:
  boolean`. Wire schemas stay in context-protocol, as Skills did.
- **Acknowledgement.** Today `#listen` echoes the received filter verbatim, narrowing only
  `taskIds`, and the hub registers the raw filter. Keep that for every core key. New behaviour,
  extension keys only: a key is echoed and registered only when its extension is configured on
  this server; otherwise it is removed from both the echo and the registered filter.
- **Who attaches.** One `eventsServerExtension(catalog)` object may be shared by many servers:
  stateless HTTP builds a throwaway server per POST, all borrowing one hub. So list-change fan-out
  is attached to the hub, not to each server:
  - `ServerExtension` gains `attachHub?(hub: { notify(key: string, notification:
    ServerNotification): void }): () => void`.
  - The hub owner calls it once: a stdio or stateful server that creates its own hub, or the
    `http-server` code that creates the shared hub. Borrowing servers never call it.
  - `hub.notify` fans out to every listen stream whose registered filter has `key: true`.
  - The returned detach runs when the hub owner disposes the hub.
- **No per-server `dispose`.** Per-server teardown is covered by stream signals and graceful
  shutdown above, so the earlier `dispose` hook is dropped.

### Core: client helper (`@mokei/context-client`)

```ts
/** @internal */
openStream<Result>(
  client: ContextClient,
  method: string,
  params: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): { notifications: ReadableStream<ServerNotification>; result: Promise<Result> }
```

- **Routing.** Notifications carrying the request's subscription id go to `notifications`. Reuse
  the routing listen already does by `_meta[subscriptionId]`; don't add a second router.
- **Gate.** It runs the client extension gate (`requireClientExtension`), like the Skills helpers.
- **Timeout.** It applies no default request timeout.
- **Ending.** Cancelling `notifications` or aborting `signal` sends `notifications/cancelled` on
  stdio, or aborts the HTTP request. `result` resolves with the terminal result if one arrives,
  and rejects with an `RPCError` on an error response. A clean close of the transport with no
  terminal result closes `notifications`, and `result` rejects with an abort or close error.
  Clients must not depend on the terminal.

### Protocol (`@mokei/context-protocol`)

- **`EVENTS` registry entry.**
  - `id: 'io.modelcontextprotocol/events'`, for `2026-07-28` only.
  - Client methods: `events/list`, `events/poll`, `events/stream`.
  - The client declaration is optional, so the server gate uses `clientDeclaration: 'none'`, as
    for Skills.
  - Server settings: `{ listChanged?: boolean }`.
- **Wire schemas and types**, field names exactly as SEP-3415:
  - `EventType`: `name`, `description`, `delivery` (non-empty subset of
    `'poll' | 'push' | 'webhook'`), `inputSchema`, `payloadSchema`, `_meta?`.
  - `events/list` result: `{ events, nextCursor? }`.
  - `events/poll` params: `name`, `arguments`, `cursor: string | null`, `maxAgeMs?`, `maxEvents?`.
  - `events/poll` result: `events`, `cursor: string | null`, `truncated`, `hasMore`, `nextPollMs`.
  - `EventOccurrence`: `eventId`, `name`, `timestamp` (ISO 8601), `data` (object), `_meta?`.
  - `events/stream` params: `name`, `arguments`, `cursor`, `maxAgeMs?`, `heartbeatMs?`.
  - `notifications/events/active`: `cursor`, `truncated`, `heartbeatMs`.
  - `notifications/events/event`: an occurrence plus `cursor`.
  - `notifications/events/heartbeat`: `cursor`.
  - `notifications/events/error`: `error`. Recoverable; the stream stays open.
  - `notifications/events/terminated`: `error`. Ends the stream.
  - `notifications/events/list_changed`.
- **Error code constants:** `NotFound` −32023, `Forbidden` −32024, `ResourceExhausted` −32025,
  `Unsupported` −32026. `CallbackEndpointError` −32027 is defined for completeness and unused this
  round.
- **HTTP headers.**
  - `http-headers.ts` maps `events/poll` and `events/stream` to `params.name` for `Mcp-Name`
    (SEP-3415 MUST). This is a per-method protocol table, not Events behaviour.
  - `Mcp-Param-*` mirroring of `x-mcp-header` event arguments is deferred. Client-side mirroring
    today works by `http-client` intercepting `tools/list`; doing the same for `events/list` would
    put Events knowledge in core, and a clean hook is its own piece of work. My call: this round,
    `createEventCatalog` rejects any `inputSchema` that carries `x-mcp-header`, so mokei servers
    never require the headers. Talking to a third-party server that annotates event arguments over
    HTTP fails with its `HeaderMismatch`; note it in the client README and in the backlog.

### Core: client listen filter hook (`@mokei/context-client`)

Today the client builds its listen filter only from the tools, prompts and resources
capabilities, and routes list changes through the closed `LIST_CHANGED_EVENTS` map.

- Client extension entries may contribute listen filter keys and handled notification methods.
  For Events: the key `eventsListChanged`, when the server declared `listChanged: true`, and the
  method `notifications/events/list_changed`.
- The client opens or extends its listen with those keys and emits matching notifications to the
  extension's listener, with no new router.
- `EventsClient.onListChanged(listener): () => void` is built on it. My call: in scope, so
  `list_changed` is tested end to end, not with raw frames.

### `@mokei/extension-events-server`

**Event types and catalog:**

```ts
type EventTypeDefinition = {
  name: string
  description: string
  inputSchema: JSONSchema
  payloadSchema: JSONSchema
  delivery?: ReadonlyArray<'poll' | 'push'>   // default both
  /** Whether an occurrence matches a subscriber's arguments. Default: always. */
  matches?(arguments: Record<string, unknown>, data: Record<string, unknown>): boolean
  /** Authorize a subscriber; throw RPCError Forbidden to refuse. Default: allow. */
  authorize?(arguments: Record<string, unknown>, auth: RequestAuth | undefined): void | Promise<void>
}

createEventCatalog(params: {
  types: ReadonlyArray<EventTypeDefinition>
  store?: EventStore            // default createMemoryEventStore()
}): EventCatalog

type EventCatalog = {
  emit(name: string, data: Record<string, unknown>, options?: { eventId?: string; timestamp?: string }): Promise<EventOccurrence>
  define(type: EventTypeDefinition): void   // fires list_changed
  remove(name: string): void                // fires list_changed; terminates open streams with NotFound
  list(): ReadonlyArray<EventType>
}
```

- **Arguments.** Validate `arguments` against `inputSchema` with `@sozai/schema`; on failure,
  `INVALID_PARAMS`.
- **Payloads.** `emit` validates `data` against `payloadSchema` and throws on mismatch. This is a
  server-author bug, not a wire error.
- **`eventId`.** Defaults to a store-generated id, unique within the store.
- **Delivery.** `delivery` never includes `webhook` this round.

**Store interface (generic, for custom backends):**

```ts
type EventStore = {
  append(occurrence: EventOccurrence): Promise<StoredEvent>          // StoredEvent = occurrence + cursor
  read(params: { name: string; after: string | null; notBefore?: string; limit: number }):
    Promise<{ events: Array<StoredEvent>; cursor: string | null; truncated: boolean; hasMore: boolean }>
  /** Live tail after a cursor; the stream ends when `signal` aborts. */
  tail(params: { name: string; after: string | null; signal: AbortSignal }): ReadableStream<StoredEvent>
  /** Current head cursor, for `cursor: null` ("from now"). */
  head(name: string): Promise<string | null>
}
```

- **Division of work.** The store does not filter by arguments. The catalog applies `matches` on
  read and tail.
- **Cursors** are opaque strings owned by the store.
- **`truncated`** is set when retention has dropped events after the requested cursor, or when
  `notBefore` (from `maxAgeMs`) passes it.
- **Unknown cursors.** An unknown or foreign cursor, for example one from before a restart, reads
  from the oldest retained event with `truncated: true`. It is never an error.

**`createMemoryEventStore`:**

```ts
createMemoryEventStore(options?: { maxEventsPerType?: number; maxAgeMs?: number }): EventStore
```

- **Defaults:** 1000 events per type, 1 hour. My call; easy to change.
- **Cursors** encode a per-store epoch plus a monotonic sequence.
- **Tail.** Each tail consumer has a bound. A slow consumer errors its stream, which surfaces as
  `terminated` with `ResourceExhausted`; it never grows memory.

**`eventsServerExtension(catalog, options?)`:**

- `options`: `{ heartbeatMs?: { default: number; min: number; max: number }; nextPollMs?: number;
  maxEventsPerPoll?: number }`. Defaults are 30 000 / 5 000 / 300 000 ms, a 5 000 ms poll interval
  and 100 events per poll. My calls.
- **`events/list`:** paged like `tools/list`.
- **`events/poll`:**
  - Unknown name: `NotFound`. The type lacks `poll` delivery: `Unsupported`.
  - Then authorize, and read with `limit = min(maxEvents ?? max, max)`.
  - `cursor: null` returns no events, with the head cursor.
  - It is never cached.
- **`events/stream`:**
  - Same checks, with `push` in place of `poll`.
  - Grant `heartbeatMs` by clamping the request to `[min, max]`, defaulting to `default`.
  - Then `request.stream()`. Write `active` first, with the cursor and `truncated`. Next, the
    replay after the cursor, filtered through `matches`. Then the live tail, with a heartbeat
    every granted interval carrying the latest cursor.
  - On catalog `remove`, write `terminated` with `NotFound`, then close.
  - Store tail errors become `terminated`, then close.
  - A failed `matches` call is a per-event `notifications/events/error`, and the stream continues.
- **List changes.** Declares `listChanged: true`, contributes the listen filter key
  `eventsListChanged`, and in `attachHub` subscribes to the catalog so `define` and `remove` call
  `hub.notify('eventsListChanged', …)` once per hub. The returned detach unsubscribes.
- **Streams declared.** `streaming: ['events/stream']`; `uncached: ['events/poll',
  'events/stream']`.

### `@mokei/extension-events-client`

```ts
createEventsClient(client: ContextClient): EventsClient   // client built with extensions: [EVENTS]

type EventsClient = {
  listEvents(params?: { cursor?: string }): Promise<{ events: Array<EventType>; nextCursor?: string }>
  listAllEvents(): Promise<Array<EventType>>                       // via listPaged
  poll(params: PollEventsParams): Promise<PollEventsResult>
  stream(params: StreamEventsParams, options?: { signal?: AbortSignal }):
    { frames: ReadableStream<EventStreamFrame>; result: Promise<unknown> }   // raw, typed frames
  watch(params: WatchParams, options?: { signal?: AbortSignal }): ReadableStream<WatchItem>
}

type WatchParams = {
  name: string
  arguments?: Record<string, unknown>
  cursor?: string | null
  maxAgeMs?: number
  mode?: 'auto' | 'stream' | 'poll'
}

type WatchItem =
  | { type: 'event'; event: EventOccurrence; cursor: string | null }
  | { type: 'gap'; cursor: string | null }            // truncated: true seen
  | { type: 'error'; error: { code: number; message: string; data?: unknown } }   // recoverable
```

- **`watch` mode.**
  - `auto` picks `stream` when the type's `delivery` includes `push`, else `poll`, after one
    `events/list` lookup.
  - An explicit mode the type doesn't list errors with `Unsupported` before any request.
- **Stream mode.** Track the last cursor from each frame.
  - Treat 3× the granted `heartbeatMs` of silence as dead.
  - On a dead stream or transport loss, reconnect with the last cursor after jittered exponential
    backoff: base 1 s, cap 30 s, full jitter. My call.
  - `terminated` ends `watch` with an error, and does not reconnect.
- **Poll mode.**
  - `hasMore: true`: poll again immediately.
  - Otherwise wait `max(nextPollMs, 1000)`.
  - Errors back off like reconnects. `NotFound`, `Forbidden` and `Unsupported` are fatal.
- **Dedup.** Drop an `eventId` seen within the last 1 000 ids, in a bounded LRU. My call.
- **Payloads.** Not validated against `payloadSchema`; they are passed through as untrusted data.
  The wire schema validates occurrence shape. My call; payload validation can be added as an
  option later.

### CLI (`mokei`)

```
mokei events list [-p <protocol>] <command> [args...]
mokei events watch <name> [--args <json>] [--cursor <cursor>] [--max-age <ms>]
                   [--mode auto|stream|poll] [-p <protocol>] <command> [args...]
```

- **Spawning.** Both spawn the server over stdio the way `inspect` does: same option parsing,
  same `parseProtocolOption`. The default protocol is `auto`. If the negotiated revision lacks
  Events, exit with a clear error.
- **`list`.** Prints one JSON line per event type to stdout.
- **`watch`.**
  - Prints one JSON line per event, `{"event":…,"cursor":…}`, to stdout.
  - Gaps and recoverable errors go to stderr as one JSON line each, e.g.
    `{"gap":true,"cursor":…}`.
  - On SIGINT or SIGTERM it cancels cleanly and exits 0. Print the last cursor to stderr on exit,
    so the user can resume with `--cursor`.
  - `terminated` or a fatal error exits 1, with the error on stderr.
- **Payloads.** Printed as JSON data only, never as ANSI or formatted text. Pipe-safe:
  `mokei events watch … | jq` works.

### Test fixtures

- A small events fixture server lives in `integration-tests/support/`, not as a new package. It
  emits on a timer or on demand, through `@mokei/extension-events-server`.
- Integration suites cover:
  - the CLI over real stdio: `list`, `watch` stream mode, `watch` poll mode, resume from cursor;
  - stateless and stateful HTTP stream and poll;
  - `list_changed` over listen.

## Testing expectations

- **Core stream hook:**
  - the ordering of `active` before events;
  - close writes the terminal;
  - abort before the first frame gives an error response, abort after gives an abrupt teardown;
  - client cancel aborts the server signal;
  - backpressure teardown;
  - the stateless HTTP held stream.
  - Listen tests unchanged and passing.
- **Per-method cache:** `events/poll` carries no cache hints, `events/list` does.
- **Listen filter:** `eventsListChanged` echoed only when the extension is configured, and
  fan-out only to opted-in listeners.
- **Memory store:**
  - retention by count and age;
  - `truncated` for both causes;
  - an unknown cursor;
  - tail bound;
  - head cursor for `null`.
- **Server extension:**
  - each error code path;
  - heartbeat clamp;
  - replay then live, without duplicates across the boundary;
  - `remove` terminates.
- **Client:**
  - against a hostile server: malformed frames, a missing `active`, heartbeat silence;
  - reconnect with the last cursor;
  - poll pacing (`hasMore`, the `nextPollMs` floor);
  - dedup.
- **Gating:** all `events/*` return `METHOD_NOT_FOUND` on `2025-11-25`.
- **RN bundle:** both new packages in `PORTABLE`.

## Left to the builder

- Exact naming of the hook options: `uncached`, `streaming`, `listen.filterKeys`, `attachHub`, and
  the client filter hook.
- How listen and `request.stream()` share the internal building block.
- Where the `x-mcp-header` generalisation lives.
- Internal module layout in each new package.
