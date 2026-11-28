# Mokei Events extension server

Server support for the Events MCP extension (`io.modelcontextprotocol/events`, revision
`2026-07-28`). An event catalog declares the event types a server offers and records occurrences
with `emit`. Occurrences are kept in a pluggable `EventStore`; the in-memory store is the only
backend shipped. The package is portable: it has no Node.js-specific imports.

## Installation

```sh
npm install @mokei/extension-events-server
```

## Usage

```typescript
import { createEventCatalog } from '@mokei/extension-events-server'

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

await catalog.emit('order.created', { orderId: 'o-123' })
```

## API

- `createEventCatalog({ types, store? })` - Build an `EventCatalog` from `EventTypeDefinition`s.
  `emit` validates the payload against `payloadSchema`; `define` and `remove` change the served
  types. Delivery defaults to `poll` and `push`; webhook delivery is not supported. An
  `inputSchema` carrying an `x-mcp-header` annotation is rejected.
- `createMemoryEventStore({ maxEventsPerType?, maxAgeMs? })` - In-memory `EventStore` keeping up
  to 1000 events per type for 1 hour by default. Tails read lazily from the retained events; a
  consumer whose next unread event is evicted gets a `ResourceExhausted` error instead of growing
  memory.
- `EventStore` - The interface for custom backends: `append`, `read`, `tail` and `head`. Cursors
  are opaque strings owned by the store; an unknown cursor reads from the oldest retained event
  with `truncated: true`.

## [Documentation](https://mokei.dev)
