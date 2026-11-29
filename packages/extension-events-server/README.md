# Mokei Events extension server

Server support for the Events MCP extension (`io.modelcontextprotocol/events`, revision
`2026-07-28`). An event catalog declares the event types a server offers and records occurrences
with `emit`; `eventsServerExtension` serves it on a `ContextServer` as `events/list`,
`events/poll` and `events/stream`. Occurrences are kept in a pluggable `EventStore`; the in-memory store is the only
backend shipped. The package is portable: it has no Node.js-specific imports.

## Installation

```sh
npm install @mokei/extension-events-server
```

## Usage

```typescript
import { serveProcess } from '@mokei/context-server-node'
import { createEventCatalog, eventsServerExtension } from '@mokei/extension-events-server'

const catalog = createEventCatalog({
  types: [
    {
      name: 'order.created',
      description: 'An order was created.',
      inputSchema: { type: 'object', properties: { customer: { type: 'string' } } },
      payloadSchema: {
        type: 'object',
        properties: { orderId: { type: 'string' } },
        required: ['orderId'],
      },
    },
  ],
})

// Serves over stdio.
serveProcess({
  name: 'orders',
  version: '1.0.0',
  // Needed for `notifications/events/list_changed`, delivered over `subscriptions/listen`.
  subscriptions: true,
  extensions: [eventsServerExtension(catalog)],
})

await catalog.emit('order.created', { orderId: 'o-123' })
```

### List changes over HTTP

`notifications/events/list_changed` travels on `subscriptions/listen` streams, so it needs a
subscription hub. On stdio, `subscriptions: true` (as above) is enough. On Streamable HTTP, build
the hub with `createSubscriptionHub` and give it the same extension object as every per-POST
server; the hub attaches extensions by identity, and one it was not given never reaches listen
streams:

```typescript
import { ContextServer, createSubscriptionHub } from '@mokei/context-server'
import { serveHTTP } from '@mokei/http-server'

const extension = eventsServerExtension(catalog)
const subscriptionHub = createSubscriptionHub({ events, extensions: [extension] })

await serveHTTP({
  subscriptionHub,
  createServer: ({ transport, subscriptionHub, connectionID }) =>
    new ContextServer({
      name: 'orders',
      version: '1.0.0',
      transport,
      subscriptionHub,
      connectionID,
      extensions: [extension],
    }),
})
```

Here `events` is the hub's producer events source (`EventsSource<ServerEvents>`), shared by every
per-POST server.

## API

- `eventsServerExtension(catalog, { heartbeatMs?, nextPollMs?, maxEventsPerPoll? })` - Serve the
  catalog through a `ContextServer`'s `extensions` option, on `2026-07-28` only.
  - `events/list` returns every type on one page, with the server's cache hints.
  - `events/poll` reads up to `maxEventsPerPoll` (default 100) events after the cursor, and
    returns `nextPollMs` (default 5000). A `null` cursor returns no events and the head cursor.
    Poll results are never cached.
  - `events/stream` writes `notifications/events/active` first, then the retained events after
    the cursor, then live events, with a heartbeat carrying the latest cursor. The heartbeat
    interval is the requested `heartbeatMs` clamped to `heartbeatMs.min`-`heartbeatMs.max`
    (default 30000, clamped to 5000-300000). `eventsServerExtension` throws a `TypeError` when a
    `heartbeatMs` bound is not a finite number above 0, or when `min` exceeds `max`.
  - Removing a type, or a consumer falling behind the store's retention, ends its open streams
    with `notifications/events/terminated` (`NotFound` -32023, `ResourceExhausted` -32025), then
    the terminal `{ resultType: 'complete' }`.
  - Unknown types answer `NotFound` (-32023), a type without the requested delivery `Unsupported`
    (-32026), and invalid arguments `INVALID_PARAMS`. An `authorize` hook may throw `Forbidden`
    (-32024).
  - `matches` filters occurrences by subscription arguments. A `matches` that throws sends
    `notifications/events/error` on a stream, which stays open; a poll skips that occurrence.
  - Catalog `define` and `remove` send `notifications/events/list_changed` to
    `subscriptions/listen` streams opted in with `eventsListChanged`.
- `createEventCatalog({ types, store? })` - Build an `EventCatalog` from `EventTypeDefinition`s.
  `emit` validates the payload against `payloadSchema`; `define` and `remove` change the served
  types. `events` is an `EventsSource` (`@sozai/event`) firing `listChanged` and `removed` (the
  type name). Delivery defaults to `poll` and `push`; webhook delivery is not supported. An
  `inputSchema` carrying an `x-mcp-header` annotation is rejected.
- `createMemoryEventStore({ maxEventsPerType?, maxAgeMs? })` - In-memory `EventStore` keeping up
  to 1000 events per type for 1 hour by default. Tails read lazily from the retained events; a
  consumer whose next unread event is evicted gets a `ResourceExhausted` error instead of growing
  memory.
- `EventStore` - The interface for custom backends: `append`, `read`, `tail` and `head`, plus an
  optional `purge`. Cursors are opaque strings owned by the store; an unknown cursor reads from
  the oldest retained event with `truncated: true`. Catalog `remove()` calls `purge` to drop the
  type's retained events and end its tails, so a type re-defined under the same name never
  replays old events to old cursors; `define()` over an existing name keeps its history. An
  asynchronous `purge` is not awaited: an event the re-defined type emits while it still runs may
  be purged too. Without `purge`, retained events survive removal.

## Trying a server

`mokei events list <command> [args...]` and `mokei events watch <name> <command> [args...]`, from
the `mokei` CLI, spawn a stdio server and print its event types or events as JSON lines.

## [Documentation](https://mokei.dev)
