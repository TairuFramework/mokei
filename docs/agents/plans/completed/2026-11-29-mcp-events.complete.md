# MCP Events: extension packages, core stream hook, CLI consumer

**Status:** complete (2026-11-29)

Item 4 of the MCP extensions backlog (`docs/agents/plans/backlog/2026-11-25-mcp-extensions.md`).
Implements `io.modelcontextprotocol/events` (Beta, SEP-3415 Final) on protocol revision
`2026-07-28`. A server declares event types, emits occurrences and serves them by poll and push;
a client lists, polls and streams them, resuming from cursors; the CLI consumes them from a real
binary. Events is the second extension on the internal extension hooks after Skills, and the first
that needs a long-lived response, so it also proved the hook shape beyond request/response.

## Approach

Three options were considered:

1. A generic stream hook in core (chosen). Reusable by later extensions, keeps streaming logic in
   one place.
2. Events served in core beside `subscriptions/listen`. Reverses the extension-packages decision.
3. Exposing raw RPC internals to extensions. Duplicates backpressure, frame stamping and teardown.

The hook uses standard Web Streams. Storage is in memory only, behind a generic `EventStore`
interface so persistent backends can be added later.

## What was built

- **`@mokei/context-protocol`:** Events wire schemas and types, the `EVENTS` registry entry, the
  methods wired into `2026-07-28` only, and error codes defined once as named constants
  (-32023 NotFound, -32024 Forbidden, -32025 ResourceExhausted, -32026 Unsupported; provisional).
  Extension listen filter keys are declared in the registry (`listenFilterKeys`; Events declares
  `eventsListChanged`).
- **`@mokei/context-server`:** generic, `@internal` extension hooks:
  - `request.stream({ result?, maxPendingFrames? })` returns `{ writable, response }`. It is
    built on one held-stream building block shared with `subscriptions/listen`, so listen is
    unchanged and there is no second writer.
  - `ServerExtension` gains `uncached`, `streaming`, `listen.filterKeys` and `attachHub`, so an
    extension can opt methods out of cache hints, declare streaming methods, add listen filters
    and fan out its own notifications through the subscription hub.
  - `CreateSubscriptionHubParams.extensions` is public: HTTP users building a hub pass the same
    extension objects they pass to `createServer`.
- **`@mokei/http-server`:** streaming methods run as held exchanges in the stateless path, with no
  deadline, counted under `maxSubscriptionExchanges`, refused during shutdown and disposed on
  shutdown (`Promise.allSettled`, so session disposal always runs).
- **`@mokei/context-client`:** `@internal` `openStream` (bounded by `maxBufferedNotifications`,
  default 1000, overflow ends the stream with ResourceExhausted) and `onListenNotification`;
  public `closedSignal`.
- **`@mokei/extension-events-server`:** `createEventCatalog` (define, remove, emit; payloads
  validated against each type's schema), `EventStore` with `createMemoryEventStore`, and
  `eventsServerExtension(catalog)` serving `events/list`, `events/poll`, `events/stream` and
  `notifications/events/list_changed`.
- **`@mokei/extension-events-client`:** `createEventsClient(client)` with `listEvents`, `poll`,
  `stream`, `onListChanged` and a resilient `watch`.
- **`@mokei/host`, `@mokei/host-node`:** an `extensions` option on `createHostedContext` and
  `spawnHostedContext`.
- **CLI:** `mokei events list` and `mokei events watch`, printing NDJSON.
- **Core JSON-RPC error staging** (user decision, applies to every method): a malformed envelope
  gets -32600, a method the request's revision does not serve gets -32601
  `Unsupported method: <method>`, and a known method with invalid params gets -32602. Before, all
  three got -32600. `ContextServer` and `ContextClient` supply the method check through the
  `assertMethodServed` hook on `ContextRPC`; one gate decides it for both validation and dispatch.

## Key decisions

- **Backpressure end to end.** Extension streams use Web Streams backpressure: a write resolves
  when the frame is delivered, and the high-water mark is `maxPendingFrames`. Events awaits
  `writer.ready`, so a stalled reader backs up to the store tail. Listen keeps its fail-at-bound
  semantics.
- **Pull-based tail.** `EventStore.tail({ name, after, notBefore?, signal })` replays retained
  events and then delivers live ones with no gap and no duplicate at the seam; the store owns that
  atomicity. Replay is lazy, so `RESOURCE_EXHAUSTED` fires only when an event the consumer has not
  read is evicted. A stream with `cursor: null` starts live from `store.head()`, matching poll.
  A tail that ends on its own terminates the stream with an internal error.
- **Stream terminal** is `{ resultType: 'complete' }`; Events marks `events/poll` and
  `events/stream` uncached, so the terminal stays the closed empty result.
- **Stream frames** carry `_meta['io.modelcontextprotocol/subscriptionId']`; frames without it fail
  validation.
- **Graceful dispose** drops queued but undelivered frames; consumers resume from their cursor.
- **Store lifecycle.** `remove()` purges the type's retained events (optional `EventStore.purge`),
  so old cursors never replay a re-defined type; `define()` over an existing name keeps history.
  Age eviction is lazy (on access and append).
- **`watch`:** reconnects with backoff, falls back to polling, deduplicates by `eventId`, pauses
  at 1000 buffered items and reopens from the last processed cursor. `terminated` with
  ResourceExhausted reconnects (yielding a gap item when truncated); every other `terminated`,
  `INVALID_PARAMS`, `METHOD_NOT_FOUND` and a closed client end it with `EventsWatchError`.
  Liveness counts only Events frames.
- **CLI:** exit 0 on Ctrl-C, including when the Ctrl-C reaches the server first; exit 1 when the
  server exits by itself or on a fatal `terminated`. The last cursor is written to stderr and a
  started write always records its cursor. Poll-mode resume is at-least-once.
- **On `2025-11-25`** `events/*` answers `METHOD_NOT_FOUND`. HTTP sessions exist only on that
  revision, so Events over HTTP is stateless only.
- **HTTP headers.** `events/poll` and `events/stream` map to `params.name` for `Mcp-Name`.
  `Mcp-Param-*` mirroring of `x-mcp-header` event arguments is deferred: doing it the way
  `http-client` does for `tools/list` would put Events knowledge in core. Until a clean hook
  exists, `createEventCatalog` rejects any `inputSchema` carrying `x-mcp-header`, and a client
  talking to a third-party server that annotates event arguments fails with its `HeaderMismatch`.
- **Payloads are untrusted:** the CLI prints them as data and never interprets them.

## Follow-on work

Kept in backlog item 4: webhook delivery, persistent stores, `Mcp-Param` mirroring for Events
methods, and Events in `mokei inspect`, `mokei chat` and session, agent and host integration.
