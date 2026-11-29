# Mokei Events extension client

Uses the Events MCP extension (`io.modelcontextprotocol/events`, revision `2026-07-28`) from a
`ContextClient`: list event types, poll, stream, and a resilient `watch` that reconnects, falls back
to polling and drops duplicates. Event payloads are untrusted data: they are passed through as
received and never checked against the type's `payloadSchema`. The package is portable: it has no
Node.js-specific imports.

## Installation

```sh
npm install @mokei/extension-events-client
```

## Usage

```typescript
import { ContextClient } from '@mokei/context-client'
import { EVENTS } from '@mokei/context-protocol'
import { createEventsClient } from '@mokei/extension-events-client'

const client = new ContextClient({
  protocolVersion: '2026-07-28',
  transport,
  extensions: [EVENTS],
})
const events = createEventsClient(client)

const reader = events.watch({ name: 'order.created', arguments: { customer: 'acme' } }).getReader()
for (;;) {
  const next = await reader.read()
  if (next.done) break
  const item = next.value
  if (item.type === 'event') console.log(item.event.data, item.cursor)
}
```

## API

- `createEventsClient(client)` - Wrap a `ContextClient` built with `extensions: [EVENTS]`. Without
  it, every request is refused locally before anything is sent.
- `listEvents({ cursor? })` - Fetch one page of event types.
- `listAllEvents()` - Fetch every page of event types.
- `poll(params)` - One `events/poll` request; rejects if the result is not a poll result.
- `stream(params, { signal?, maxBufferedNotifications? })` - One `events/stream` request as
  `{ frames, result }`. Frames are checked against their method's schema; anything else is
  dropped. No reconnects. Unread notifications are buffered up to `maxBufferedNotifications`
  (default 1000); a consumer that falls further behind cancels the request and `frames` errors
  with `ResourceExhausted` (-32025).
- `watch({ name, arguments?, cursor?, maxAgeMs?, mode? }, { signal? })` - A `ReadableStream` of
  items:
  - `{ type: 'event', event, cursor }`: `cursor` is a safe point to resume from once the item is
    handled.
  - `{ type: 'gap', cursor }`: the server reported `truncated`, so events may be missing. When
    streaming, `cursor` is the `active` cursor, already past the gap: resuming from it does not
    report the gap again. When polling, it is the request cursor from before the batch that
    reported the gap: resuming from it reports the gap again.
  - `{ type: 'error', error }`: a recoverable error, such as a malformed frame or a failed poll;
    the watch carries on.
- `onListChanged(listener)` - Call `listener` on each `notifications/events/list_changed`, received
  over `subscriptions/listen`. Returns a function that stops delivery.
- `EventsWatchError` - The error every fatal watch ending carries. It has `code`, `data` and
  `cause`.

### Watch behaviour

- **Mode.** `auto` (the default) streams when the type lists `push` delivery, else polls, after one
  `events/list` lookup. An explicit `mode` the type does not list fails with `Unsupported`
  (-32026) before any poll or stream request. An unknown type fails with `NotFound` (-32023).
- **Streaming.** The watch tracks the cursor of every frame. A stream that does not open with
  `notifications/events/active`, or carries no Events frame for 3 x its granted `heartbeatMs`, is
  dead: other notifications on the stream do not keep it alive. A dead or closed stream reopens
  from the last cursor after a full-jitter backoff (base 1 s, cap 30 s). `terminated` with
  `ResourceExhausted` (-32025) reopens the same way. Any other `terminated` ends the watch with
  `EventsWatchError`.
- **Transport loss.** A stream or poll that fails while the client stays connected backs off
  (capped at 30 s) and retries. After `maxAttempts` consecutive failures (1 to 100, default 100)
  the watch ends with `EventsWatchError` `Internal error` (-32603), its `cause` a
  `RetryExhaustedError` from `@sozai/async`. An event or heartbeat resets the count. Once the client's connection closes
  (`closedSignal` aborted), the watch ends with `EventsWatchError` `Internal error` (-32603) at any
  stage -- type lookup, open stream, poll or backoff wait -- after the items already buffered.
- **Polling.** With `hasMore: true` the next poll runs at once; otherwise the watch waits
  `max(nextPollMs, 1000)` ms. Failed polls back off like reconnects.
- **Fatal errors.** Every fatal ending is an `EventsWatchError`. `NotFound`, `Forbidden`,
  `Unsupported`, `Invalid params` and `Method not found` from the server keep their code and
  `data`. A local refusal, such as an undeclared extension, ends with `Unsupported` or
  `Method not found`, with the original error as `cause`. Items already buffered are read before
  the error. A transient failure of the `events/list` lookup yields an error item and is retried
  with backoff. A closed client connection ends the watch as described under Transport loss.
- **Dedup.** An event id seen among the last 1000 ids is dropped.
- **Slow consumers.** Up to 1000 items are buffered. Past that, the stream is cancelled, and it is
  reopened from the last buffered cursor once the consumer has read the buffer down to 500 items.
  Polling waits for the same low watermark before each request.

### Limitations

- `x-mcp-header` annotations on event arguments are not mirrored as `Mcp-Param-*` HTTP headers.
  Over Streamable HTTP, a third-party server that annotates event arguments rejects these requests
  with its `HeaderMismatch` error. Mokei's own Events server never requires the headers.

## Command line

The `mokei` CLI's `mokei events list` and `mokei events watch` are built on this client: they
spawn a stdio server and print event types, or `watch` items, as JSON lines.
