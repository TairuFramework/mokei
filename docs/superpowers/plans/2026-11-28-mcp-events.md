# MCP Events Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Stage:** executing
**Mode:** tasks

**Goal:** Support `io.modelcontextprotocol/events` (poll and push) end to end: core hooks, `@mokei/extension-events-server`, `@mokei/extension-events-client`, and a `mokei events` CLI consumer.

**Architecture:**
- **Core:** gains generic `@internal` extension hooks:
  - a Web Streams `request.stream()` built on the existing listen machinery;
  - per-method uncached and streaming declarations;
  - extension listen filter keys with hub-level fan-out;
  - a client `openStream` helper and a client listen-filter hook.
- **Extension packages:** hold all Events semantics.
- **CLI:** drives the client over stdio.

**Tech Stack:** TypeScript, Web Streams (`WritableStream`, `ReadableStream`, `CountQueuingStrategy`), `@sozai/schema`, commander, vitest, pnpm/turbo/biome.

**Spec:** `docs/superpowers/specs/2026-11-28-mcp-events-design.md`. It is the binding authority; read it before any task.

## Global Constraints

- **Protocol revision:** Events is `2026-07-28` only. On `2025-11-25`, every `events/*` method answers `METHOD_NOT_FOUND`.
- **Extension id:** `io.modelcontextprotocol/events`. Field names on the wire are exactly SEP-3415's; see the spec's Protocol section.
- **Portable packages:**
  - No `node:` imports in `context-*`, `http-server`, `http-client` or either `extension-events-*` package.
  - Read Web Streams through `getReader()`, never `for await` over a `ReadableStream`.
- **Unchanged behaviour:**
  - `subscriptions/listen` wire behaviour and all its existing tests stay as they are.
  - Core listen filter keys are echoed verbatim.
- **Hook visibility:** hook types and helpers are `@internal`.
- **Error codes:** `NotFound` −32023, `Forbidden` −32024, `ResourceExhausted` −32025, `Unsupported` −32026, `CallbackEndpointError` −32027. Each is defined once, as a named constant.
- **Server defaults:**
  - Heartbeat `{ default: 30_000, min: 5_000, max: 300_000 }` ms.
  - `nextPollMs` 5_000.
  - `maxEventsPerPoll` 100.
- **Memory store defaults:** `maxEventsPerType` 1000, `maxAgeMs` 3_600_000.
- **Client defaults:**
  - Reconnect backoff: base 1_000 ms, cap 30_000 ms, full jitter.
  - Poll floor: 1_000 ms.
  - Dead stream after 3 × the granted `heartbeatMs` of silence.
  - Dedup window: 1_000 event ids.
- **Stream backpressure:** `maxPendingFrames` defaults to `DEFAULT_MAX_PENDING_FRAMES` (256), with listen's existing fail-at-bound semantics.
- **`x-mcp-header`:** `createEventCatalog` rejects any `inputSchema` that carries `x-mcp-header`. There is no `Mcp-Param-*` mirroring for events this round.
- **Repo rules:**
  - pnpm only.
  - kebab-case file names.
  - Changesets are patch only.
  - mokei-specific `_meta` keys use `dev.mokei/`.
  - Committed docs never reference `docs/superpowers/`, `/Users/`, worktrees or scratchpad.
- **Commands:**
  - Lint with `rtk proxy pnpm run lint`.
  - Build with `rtk proxy pnpm run build`.
  - Run a package's tests with `pnpm --filter <pkg> exec vitest run <file>`.
  - Cross-package tests resolve the `lib/` of their dependencies, so rebuild those dependencies first.
- **Commit trailer:**
  - `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  - `Claude-Session: https://claude.ai/code/session_01P6ASyxpPboP9pEXvhS9irB`

## Review Focus

1. **A client cancels `events/stream` mid-replay.** The server handler's `signal` aborts, the store tail is released, and no frame is written after the cancel. Covered in Task 7.
2. **An event is emitted at the replay/live boundary.** An event emitted while replay is being written appears exactly once: not lost, not duplicated. Covered in Task 7.
3. **A `watch` reconnect after a server restart.** The new memory store has a new epoch, so the old cursor is unknown. The client gets a `gap` item, then continues. It never errors and never loops. Covered in Task 8.
4. **The CLI is killed while piped (`mokei events watch … | head -1`).** EPIPE on stdout causes a clean cancel and exit 0, with no stack trace. Covered in Task 9.
5. **A stateless HTTP POST server is disposed while other streams are open.** One per-POST server ending must not detach list-changed fan-out, or close the streams of other servers. Covered in Tasks 2 and 4.

---

### Task 1: Protocol: Events registry, schemas, errors, header table

**Files:**
- Create: `packages/context-protocol/src/events.ts`
- Modify:
  - `packages/context-protocol/src/extensions.ts`, to add `EVENTS` to `EXTENSIONS`;
  - `packages/context-protocol/src/http-headers.ts`;
  - `packages/context-protocol/src/subscriptions.ts`, or wherever the `SubscriptionFilter` schema lives, to add `eventsListChanged`;
  - `packages/context-protocol/src/index.ts`.
- Test: `packages/context-protocol/test/events.test.ts`

**Interfaces:**
- Produces:
  - **Constants:**
    - `EVENTS_EXTENSION = 'io.modelcontextprotocol/events'`.
    - The `EVENTS: ExtensionDefinition` registry entry: `2026-07-28` only; `clientMethods` `events/list`, `events/poll` and `events/stream`; no server methods; `clientDeclaration: 'none'`.
    - `EVENTS_ERROR = { NOT_FOUND: -32023, FORBIDDEN: -32024, RESOURCE_EXHAUSTED: -32025, UNSUPPORTED: -32026, CALLBACK_ENDPOINT_ERROR: -32027 } as const`.
  - **Schemas and types**, named `eventTypeSchema`/`EventType`, and so on:
    - `EventType`, `EventDelivery`, `EventOccurrence`;
    - `ListEventsParams` / `ListEventsResult`;
    - `PollEventsParams` / `PollEventsResult`;
    - `StreamEventsParams` / `StreamEventsResult`;
    - the notification params `EventsActive`, `EventsEvent`, `EventsHeartbeat`, `EventsError` and `EventsTerminated`;
    - the method-name constants `EVENTS_ACTIVE_METHOD = 'notifications/events/active'`, `…_EVENT_METHOD`, `…_HEARTBEAT_METHOD`, `…_ERROR_METHOD`, `…_TERMINATED_METHOD` and `EVENTS_LIST_CHANGED_METHOD`.
  - **`SubscriptionFilter`** gains `eventsListChanged?: boolean`.
  - **`MCP_NAME_HEADER_SOURCE`** gains `events/poll`, `events/stream` and `events/subscribe`, each mapped to `name`.

- [ ] **Step 1: Write failing tests** in `events.test.ts`:
  - `EVENTS` is found by method on `2026-07-28` and not on `2025-11-25`.
  - Each schema accepts the matching SEP-3415 example.
  - These are rejected:
    - an empty `delivery` array;
    - an occurrence missing `eventId`;
    - a poll result missing `nextPollMs`;
    - a non-object `data`.
  - `MCP_NAME_HEADER_SOURCE.get('events/poll') === 'name'`.
  - A listen filter with `eventsListChanged: true` validates.
- [ ] **Step 2: Run** `pnpm --filter @mokei/context-protocol exec vitest run test/events.test.ts`. Expect FAIL, because the imports are missing.
- [ ] **Step 3: Implement** in `events.ts`, mirroring how `skills.ts` defines schemas.
  - Validate `timestamp` as a string; do not parse dates.
  - `cursor` is `string | null` wherever the spec allows null.
- [ ] **Step 4: Run** the new tests and the existing `extensions.test.ts` and `subscriptions.test.ts`. Expect PASS.
- [ ] **Step 5: Commit** with `feat(context-protocol): Events extension schemas and registry entry`.

### Task 2: Server: uncached and streaming declarations, extension listen filter keys, hub notify

**Files:**
- Modify:
  - `packages/context-server/src/extension.ts`;
  - `packages/context-server/src/server.ts`: the extension constructor loop at about line 344, the cache application at about line 831, `#listen` filter handling at about line 1180, and hub creation at about line 418;
  - `packages/context-server/src/subscriptions.ts`: `SubscriptionHub` and `createSubscriptionHub`.
- Test: `packages/context-server/test/extension-hook.test.ts` (extend)

**Interfaces:**
- **Produces, on `ServerExtension`:**
  - `uncached?: ReadonlyArray<string>`.
  - `streaming?: ReadonlyArray<string>`.
  - `listen?: { filterKeys: ReadonlyArray<string> }`.
  - `attachHub?(hub: ExtensionHub): () => void`, where `type ExtensionHub = { notify(key: string, notification: ServerNotification): Promise<void> }`.
- **Produces, on the hub:**
  - `SubscriptionHub` gains `notify(key: string, notification: ServerNotification): Promise<void>` and `attachExtensions(extensions: ReadonlyArray<ServerExtension>): void`.
  - `CreateSubscriptionHubParams` gains `extensions?: ReadonlyArray<ServerExtension>`.
- **Produces, on the server:** `ContextServer` exposes `@internal get _streamingMethods(): ReadonlySet<string>`, for Task 4.
- **Ruling: who attaches.** The hub calls `attachHub` exactly once per extension object:
  - for extensions passed at creation, or via `attachExtensions`;
  - keyed by object identity, so a repeat call is a no-op;
  - and the hub calls each returned detach in `hub.dispose()`.
  - A `ContextServer` that creates its own hub passes its own `extensions`.
  - A borrowing server never attaches.
  - An HTTP user who builds a hub with `createSubscriptionHub` passes `extensions` themselves.

- [ ] **Step 1: Write failing tests:**
  - `uncached` method result has no cache hints while another method of the same extension does.
  - `listen echoes a configured extension filter key`: a server with an extension declaring `filterKeys: ['eventsListChanged']`; listen with `{ toolsListChanged: true, eventsListChanged: true }` echoes both.
  - `listen drops an extension key whose extension is not configured`: the same filter on a server without that extension echoes only `{ toolsListChanged: true }`, and `hub.notify('eventsListChanged', …)` reaches nobody.
  - `core filter keys still echo verbatim`: existing listen tests unchanged.
  - `hub.notify fans out only to opted-in listeners`: two listen streams, one opted in, so exactly one receives the notification, stamped with its `subscriptionId`.
  - `attachHub runs once per hub and detaches on hub dispose`: an owner server plus two borrowing servers on the same hub; disposing a borrower does not call detach; disposing the owner does.
- [ ] **Step 2: Run** `pnpm --filter @mokei/context-server exec vitest run test/extension-hook.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
  - The set of uncached methods is excluded from `#extensionMethods` when cache hints are applied.
  - Filter-key acceptance covers both the echo and the registered `SubscriptionEntry.filter`.
  - `hub.notify` reuses `fanOut` with `(filter) => (filter as Record<string, unknown>)[key] === true`.
- [ ] **Step 4: Run** every context-server test: `pnpm --filter @mokei/context-server exec vitest run`. Expect PASS, including all existing listen and subscription tests.
- [ ] **Step 5: Commit** with `feat(context-server): extension cache, streaming and listen-filter hooks`.

### Task 3: Server: `request.stream()` on the shared listen building block

**Files:**
- Create: `packages/context-server/src/held-stream.ts`. It holds the shared building block: frame decoration with `subscriptionId`, `SubscriptionWriter` sink and teardown, held response, and graceful-end registration.
- Modify:
  - `packages/context-server/src/extension.ts`, to add `stream` to `ExtensionHandlerRequest`;
  - `packages/context-server/src/server.ts`: `#listen` refactored onto `held-stream.ts`, `#dispatchExtension` passing `stream`, and `_beforeTransportClose` ending open streams gracefully;
  - `packages/context-server/src/index.ts`.
- Test: `packages/context-server/test/extension-stream.test.ts`

**Interfaces:**
- Consumes: `streaming` from Task 2. `request.stream` is defined only for methods listed there; calling it otherwise throws `TypeError`.
- Produces:
  ```ts
  type ExtensionStreamOptions = { result?: Record<string, unknown>; maxPendingFrames?: number }
  type ExtensionStream = { writable: WritableStream<ServerNotification>; response: HeldResponse<ServerResult> }
  // on ExtensionHandlerRequest:
  stream(options?: ExtensionStreamOptions): ExtensionStream
  ```
  - `close()` flushes, then writes `result` (default `{}`), wrapped like a core result.
  - `abort(reason)`, or a write error before any frame has been written, answers with `reason` if it is an `RPCError`, else `INTERNAL_ERROR`.
  - After the first frame, `abort` tears down abruptly.
  - Client cancel errors the writable and aborts `request.signal`.
  - Graceful dispose ends every open stream like `close()`.

- [ ] **Step 1: Write failing tests** in `extension-stream.test.ts`, using a test extension whose `streaming` lists `x/stream`, over a direct transport pair:
  - `frames arrive in order, stamped with subscriptionId`.
  - `close writes the terminal result after all frames`.
  - `abort before first frame returns the RPCError response`.
  - `abort after a frame ends abruptly without a terminal`.
  - `client cancel aborts the handler signal and errors the writable`.
  - `exceeding maxPendingFrames tears the stream down`: a stalled sink, with `maxPendingFrames: 2`, then a third write.
  - `graceful dispose writes the terminal of every open stream`.
  - `stream() on an undeclared method throws TypeError`.
- [ ] **Step 2: Run** `pnpm --filter @mokei/context-server exec vitest run test/extension-stream.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement `held-stream.ts`.**
  - Move listen's decoration, sink, teardown and held-response wiring out of `#listen`, and have both `#listen` and `request.stream()` use it.
  - Wrap `SubscriptionWriter` in a `WritableStream` with `CountQueuingStrategy({ highWaterMark: maxPendingFrames })`. Each `write` enqueues into the writer, and the stream's `close` resolves the terminal.
- [ ] **Step 4: Run** every context-server test, plus `pnpm --filter @mokei/http-server exec vitest run test/subscriptions.test.ts`. Expect PASS with listen tests unchanged.
- [ ] **Step 5: Commit** with `feat(context-server): Web Streams stream hook for extension methods`.

### Task 4: HTTP server: held-exchange routing for streaming extension methods

**Files:**
- Modify:
  - `packages/http-server/src/handler.ts`: the listen branch at about line 624, generalised into a held exchange;
  - `packages/http-server/src/subscriptions.ts`: `runSubscriptionExchange`, generalised or renamed internally.
- Test: `packages/http-server/test/extension-stream.test.ts`

**Interfaces:**
- Consumes: `ContextServer._streamingMethods` from Task 2, and `request.stream()` from Task 3.
- **Behaviour:**
  - A stateless `2026-07-28` POST whose method is in the per-POST server's `_streamingMethods` takes the same path as `subscriptions/listen`: a held SSE response, close and abort handling, and borrower self-dispose.
  - It counts under `maxSubscriptionExchanges`, and is rejected during shutdown like listen.
  - Stateful sessions need no change beyond a test.

- [ ] **Step 1: Write failing tests:**
  - `stateless streaming method holds the SSE response open and streams frames`.
  - `client abort of the POST aborts the handler signal`.
  - `streaming exchanges count toward maxSubscriptionExchanges`: cap 1, with one listen open, so a stream POST gets the same rejection listen gets.
  - `disposing one per-POST server leaves another open stream and the hub attachment intact`. This is Review Focus 5.
  - `stateful session streams the same way`.
- [ ] **Step 2: Run** `pnpm --filter @mokei/http-server exec vitest run test/extension-stream.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.** The branch condition becomes `body.method === 'subscriptions/listen' || isStreamingMethod(body.method)`. Resolve the streaming set from the per-POST server, since `createServer` builds it. Build it before routing, as listen already does.
- [ ] **Step 4: Run** every http-server test. Expect PASS.
- [ ] **Step 5: Commit** with `feat(http-server): serve streaming extension methods as held exchanges`.

### Task 5: Client: `openStream` helper and extension listen-filter hook

**Files:**
- Create: `packages/context-client/src/stream.ts`
- Modify:
  - `packages/context-client/src/client.ts`: the subscription routing by `_meta[subscriptionId]`, `#autoOpenFilter` at about line 1419, and `LIST_CHANGED_EVENTS` routing at about line 1557;
  - `packages/context-client/src/index.ts`.
- Test: `packages/context-client/test/extension-stream.test.ts`

**Interfaces:**
- Produces `openStream`:
  ```ts
  /** @internal */
  function openStream<Result>(client: ContextClient, method: string, params: Record<string, unknown>,
    options?: { signal?: AbortSignal }): { notifications: ReadableStream<ServerNotification>; result: Promise<Result> }
  ```
  - It calls `requireClientExtension` and applies no request timeout.
  - Cancelling the reader, or aborting `signal`, cancels the request.
  - A close with no terminal closes `notifications`, and `result` rejects.
- Produces `onListenNotification`:
  ```ts
  /** @internal */
  function onListenNotification(client: ContextClient, params: {
    filterKey: string; method: string; enabled: () => boolean; listener: (notification: ServerNotification) => void
  }): () => void
  ```
  - It adds `filterKey: true` to the auto-open listen filter while `enabled()` returns true, re-opening or extending listen the same way a `subscribeResource` change does.
  - It routes notifications of `method` to `listener`.

- [ ] **Step 1: Write failing tests**, against a `ContextServer` with a Task 3 test extension:
  - `openStream yields routed notifications then resolves result`.
  - `two concurrent streams do not cross notifications`.
  - `cancel sends notifications/cancelled and the server signal aborts`.
  - `error response rejects result and errors notifications`.
  - `a stream outlives the default request timeout`: set a small client timeout, and the stream stays open past it.
  - `onListenNotification adds the filter key and receives the notification`.
  - `onListenNotification unsubscribe removes the key on the next listen`.
- [ ] **Step 2: Run** `pnpm --filter @mokei/context-client exec vitest run test/extension-stream.test.ts`. Expect FAIL. Rebuild `context-server` first.
- [ ] **Step 3: Implement.**
  - Reuse the existing subscription-id routing map; do not add a second router.
  - Add a registry of listen contributions that `#autoOpenFilter` merges.
- [ ] **Step 4: Run** every context-client test. Expect PASS.
- [ ] **Step 5: Commit** with `feat(context-client): openStream and listen-filter hooks for extensions`.

### Task 6: `@mokei/extension-events-server`: event store and catalog

**Files:**
- Create the package `packages/extension-events-server/`, copying `package.json`, `tsconfig*.json` and the README layout from `extension-skills-server`. Its dependencies are `@mokei/context-protocol`, `@mokei/context-server`, `@sozai/schema` and `@sozai/event` if needed.
- Create `src/store.ts` (`EventStore`, `StoredEvent`, `createMemoryEventStore`), `src/catalog.ts` (`createEventCatalog`, `EventCatalog`, `EventTypeDefinition`) and `src/index.ts`.
- Test: `test/store.test.ts` and `test/catalog.test.ts`.

**Interfaces:**
- Produces exactly the spec's `EventTypeDefinition`, `EventCatalog`, `EventStore` and `createMemoryEventStore(options?)` signatures, plus:
  ```ts
  type StoredEvent = EventOccurrence & { cursor: string }
  // EventCatalog additionally (for Task 7):
  get(name: string): EventTypeDefinition | undefined
  readonly store: EventStore
  onListChanged(listener: () => void): () => void
  onRemoved(listener: (name: string) => void): () => void
  validateArguments(name: string, args: Record<string, unknown>): Record<string, unknown> // throws RPCError INVALID_PARAMS
  ```
- **Cursors:** `"<epoch>:<seq>"`, where the epoch is a random id generated per store with `@sozai/runtime` `getRandomID`, so it stays RN-safe. A cursor is opaque to callers.

- [ ] **Step 1: Write failing tests:**
  - **Store:**
    - `append assigns increasing cursors`;
    - `read after cursor returns later events in order`;
    - `limit sets hasMore`;
    - `retention by count sets truncated for an evicted cursor`;
    - `notBefore past the cursor sets truncated`;
    - `unknown epoch cursor reads from oldest with truncated` (Review Focus 3 server half);
    - `head returns latest cursor or null when empty`;
    - `tail delivers appended events after the cursor`;
    - `tail ends on abort`;
    - `slow tail consumer errors instead of growing memory`, with 1001 unread appends.
  - **Catalog:**
    - `emit validates payload and throws on mismatch`;
    - `emit generates unique eventId and ISO timestamp`;
    - `inputSchema with x-mcp-header is rejected`;
    - `define and remove fire onListChanged`;
    - `remove fires onRemoved`;
    - `validateArguments rejects with INVALID_PARAMS`;
    - `delivery defaults to ['poll','push'] and never includes webhook`.
- [ ] **Step 2: Run** `pnpm --filter @mokei/extension-events-server exec vitest run`. Expect FAIL, after `pnpm install --offline`.
- [ ] **Step 3: Implement.** The memory store keeps a per-name ring of up to `maxEventsPerType` events, pruned by `maxAgeMs` on append and read. Tails use a bounded `ReadableStream` (`highWaterMark` = `maxEventsPerType`) that errors with an `RPCError` `RESOURCE_EXHAUSTED` when full.
- [ ] **Step 4: Run** the tests. Expect PASS.
- [ ] **Step 5: Commit** with `feat(extension-events-server): event store and catalog`.

### Task 7: `@mokei/extension-events-server`: `eventsServerExtension`

**Files:**
- Create: `packages/extension-events-server/src/extension.ts`, and export it from `src/index.ts`. Write the package README.
- Test: `packages/extension-events-server/test/extension.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 3 and 6.
- Produces:
  ```ts
  eventsServerExtension(catalog: EventCatalog, options?: {
    heartbeatMs?: { default: number; min: number; max: number }; nextPollMs?: number; maxEventsPerPoll?: number
  }): ServerExtension
  ```
  - `settings: { listChanged: true }`.
  - `uncached: ['events/poll', 'events/stream']`.
  - `streaming: ['events/stream']`.
  - `listen: { filterKeys: ['eventsListChanged'] }`.
  - `attachHub` subscribes `catalog.onListChanged`, which calls `hub.notify('eventsListChanged', { method: EVENTS_LIST_CHANGED_METHOD })`.

- [ ] **Step 1: Write failing tests**, through a `ContextServer` and a raw client, or the Task 5 `openStream`:
  - **list:** `events/list pages like tools/list and carries cache hints`.
  - **poll:**
    - `poll unknown name → -32023`;
    - `poll type without poll delivery → -32026`;
    - `authorize throwing Forbidden → -32024`;
    - `poll cursor null returns no events and the head cursor`;
    - `poll caps maxEvents at maxEventsPerPoll and sets hasMore`;
    - `poll result has no cache hints`;
    - `matches filters occurrences by arguments`.
  - **stream:**
    - `stream writes active first with granted heartbeat clamped to [5000, 300000]`;
    - `stream replays after cursor then delivers live events`;
    - `event emitted during replay appears exactly once` (Review Focus 2);
    - `heartbeat carries latest cursor`, using fake timers;
    - `catalog.remove terminates open streams with -32023`;
    - `client cancel mid-replay releases the tail and writes nothing after` (Review Focus 1);
    - `matches throwing sends notifications/events/error and the stream continues`.
  - **gating and list changes:**
    - `events/* is METHOD_NOT_FOUND on 2025-11-25`;
    - `list_changed reaches an opted-in listener once per hub`.
- [ ] **Step 2: Run** `pnpm --filter @mokei/extension-events-server exec vitest run test/extension.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.**
  - **Replay/live seam:** open `store.tail({ after: cursor })` before reading replay. Then drop tail items whose cursor sequence is less than or equal to the last replayed cursor. This avoids both loss and duplicates; the store exposes a cursor comparison, or the tail starts at the replay's final cursor.
  - **Writing frames:** await `writer.ready` before each write.
- [ ] **Step 4: Run** every package test. Expect PASS.
- [ ] **Step 5: Commit** with `feat(extension-events-server): serve events/list, poll and stream`.

### Task 8: `@mokei/extension-events-client`

**Files:**
- Create the package `packages/extension-events-client/`, using the `extension-skills-client` layout.
- Create `src/client.ts` (`createEventsClient`), `src/watch.ts` (the `watch` state machine) and `src/index.ts`.
- Test: `test/client.test.ts`, `test/watch.test.ts` and `test/hostile.test.ts`.

**Interfaces:**
- Consumes: `openStream`, `onListenNotification`, `requireClientExtension` and `listPaged` from Task 5 and the Skills work.
- Produces exactly the spec's `EventsClient`, `WatchParams` and `WatchItem`, plus `onListChanged(listener: () => void): () => void` and these exported types:
  - `type EventStreamFrame = { method: string; params: EventsActive | EventsEvent | EventsHeartbeat | EventsError | EventsTerminated }`.
  - `class EventsWatchError extends Error { code: number; data?: unknown }`, used for fatal endings.

- [ ] **Step 1: Write failing tests.** Use fake timers wherever timing matters.
  - **client.test:** `listAllEvents pages`, `poll validates result shape`, `stream yields typed frames`, `onListChanged fires on notifications/events/list_changed`.
  - **watch.test:**
    - mode selection:
      - `auto picks stream when push is listed, else poll`;
      - `explicit unsupported mode fails with -32026 before any events request`.
    - poll pacing:
      - `poll mode polls again immediately on hasMore`;
      - `poll mode waits max(nextPollMs, 1000)`.
    - reconnects and gaps:
      - `stream reconnects with last cursor after heartbeat silence of 3× heartbeatMs`;
      - `reconnect backoff is jittered within [0, min(30000, 1000·2^n)]`;
      - `truncated yields a gap item` (Review Focus 3 client half: a restarted server with an unknown cursor yields a gap, then events);
      - `terminated ends watch with EventsWatchError and no reconnect`;
      - `NotFound/Forbidden/Unsupported on poll are fatal`.
    - dedup:
      - `duplicate eventId within window is dropped`;
      - `window is bounded at 1000 ids`.
    - cancel: `cancel stops timers and the underlying request`.
  - **hostile.test:**
    - `malformed frame is ignored with a recoverable error item`;
    - `stream without active first is treated as dead and reconnects`;
    - `oversized eventId set never grows past window`.
- [ ] **Step 2: Run** `pnpm --filter @mokei/extension-events-client exec vitest run`. Expect FAIL.
- [ ] **Step 3: Implement.** `watch` returns a `ReadableStream<WatchItem>` whose `pull`/`start` drive one loop. Cancel aborts an internal `AbortController`. Payloads are never validated against `payloadSchema`.
- [ ] **Step 4: Run** the tests. Expect PASS. Then add both new packages to `PORTABLE` in `integration-tests/suites/rn-bundle.test.ts`, add them to `integration-tests/package.json` devDependencies, and run `pnpm --filter mokei-integration-tests exec vitest run suites/rn-bundle.test.ts`. Expect PASS.
- [ ] **Step 5: Commit** with `feat(extension-events-client): list, poll, stream and resilient watch`.

### Task 9: CLI `mokei events` and integration suites

**Files:**
- Create: `packages/cli/src/commands/events.ts`
- Modify:
  - `packages/cli/src/program.ts`, to register `createEventsCommand()`;
  - `packages/cli/package.json`, adding `@mokei/extension-events-client` as a dependency.
- Create:
  - `integration-tests/support/events-fixture-server.ts`: a stdio server with `ContextServer` and `eventsServerExtension`. Event types `tick` (push and poll, emitted every `TICK_MS` env ms, default 50) and `poll-only` (poll). It also emits on a `define` of a new type after `LIST_CHANGE_AFTER_MS`, when that is set.
  - `integration-tests/suites/cli-events.test.ts`
  - `integration-tests/suites/events-http.test.ts`
- Modify: the `integration-tests/package.json` devDependencies, adding `@mokei/extension-events-server`.
- Modify: `packages/cli/README.md`, plus the READMEs of both new packages. Document the `x-mcp-header` limitation in the client README.
- Create: `.changeset/mcp-events.md`, patch for `@mokei/context-protocol`, `@mokei/context-server`, `@mokei/context-client`, `@mokei/http-server`, `@mokei/extension-events-server`, `@mokei/extension-events-client` and `mokei`.

**Interfaces:**
- Consumes: Tasks 7 and 8. Spawn the server and parse options exactly as `commands/inspect.tsx` does, with `parseProtocolOption`.
- CLI surface, exactly as the spec's CLI section:
  - `list`: stdout gets one JSON line per `EventType`.
  - `watch`, stdout: `{"event":<occurrence>,"cursor":<c>}` per event.
  - `watch`, stderr: `{"gap":true,"cursor":<c>}`, `{"error":{…}}` for recoverable errors, and `{"cursor":<c>}` on exit.
  - Exit codes: 0 on SIGINT, SIGTERM or stdout EPIPE; 1 on `terminated` or a fatal error; 1 with a message when the negotiated revision lacks Events.

- [ ] **Step 1: Write failing tests:**
  - **`cli-events.test.ts`**, driving the real binary via `support/flow-cli/run-cli.ts` with the fixture server:
    - list:
      - `list prints one JSON line per event type`;
      - `--protocol 2025-11-25 exits 1 with an Events-unsupported message`.
    - watch:
      - `watch stream mode prints events then exits 0 on SIGINT with last cursor on stderr`;
      - `watch --mode poll on poll-only prints events`;
      - `watch --cursor resumes without repeating earlier events`;
      - `watch piped to a closed stdout exits 0 without a stack trace` (Review Focus 4).
  - **`events-http.test.ts`:**
    - `stateless HTTP stream and poll`;
    - `stateful HTTP stream`;
    - `list_changed reaches onListChanged over HTTP listen`.
- [ ] **Step 2: Build** (`rtk proxy pnpm run build`), then run `pnpm --filter mokei-integration-tests exec vitest run suites/cli-events.test.ts suites/events-http.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** `createEventsCommand(): Command`, with `list` and `watch` subcommands. Use `passThroughOptions` so server arguments are not parsed as CLI options.
- [ ] **Step 4: Rebuild**, run both suites, then `rtk proxy pnpm run lint` and `pnpm exec turbo run test:types`. Expect PASS.
- [ ] **Step 5: Commit** with `feat(cli): mokei events list and watch`.
