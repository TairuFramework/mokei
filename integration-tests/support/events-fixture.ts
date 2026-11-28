/**
 * An Events surface served by `@mokei/extension-events-server`, shared by the stdio entry
 * (`events-fixture-server.ts`, driven by the CLI suite) and the Streamable HTTP suite.
 *
 * Two event types: `tick` (push and poll) and `poll-only` (poll). Each tick emits one of each,
 * `tick` first, with deterministic event ids (`tick-1`, `poll-only-1`, ...), so two fixture
 * processes seeded alike append the same events in the same order.
 *
 * Cursors are stable across processes: the memory store's cursors carry a random per-store epoch,
 * which would make a cursor from one spawned fixture foreign to the next. `createStableStore`
 * maps them to `c<n>`, numbered by append order, so a CLI run can resume a later run's fixture
 * from a cursor it printed, as long as both seeded the same backlog.
 */
import type { EventOccurrence } from '@mokei/context-protocol'
import type { ServerConfig, ServerExtension } from '@mokei/context-server'
import {
  createEventCatalog,
  createMemoryEventStore,
  type EventCatalog,
  type EventStore,
  type EventTypeDefinition,
  eventsServerExtension,
  type StoredEvent,
} from '@mokei/extension-events-server'

export const TICK_TYPE = 'tick'
export const POLL_ONLY_TYPE = 'poll-only'
export const LATE_TYPE = 'late'

/** Below the client's 1 s poll floor, so polling runs at that floor. */
const NEXT_POLL_MS = 100

const PAYLOAD_SCHEMA = {
  type: 'object',
  properties: { n: { type: 'number' } },
  required: ['n'],
} as const

const TYPES: Array<EventTypeDefinition> = [
  {
    name: TICK_TYPE,
    description: 'Emitted on every fixture tick.',
    inputSchema: { type: 'object' },
    payloadSchema: PAYLOAD_SCHEMA,
    delivery: ['push', 'poll'],
  },
  {
    name: POLL_ONLY_TYPE,
    description: 'Emitted on every fixture tick, poll delivery only.',
    inputSchema: { type: 'object' },
    payloadSchema: PAYLOAD_SCHEMA,
    delivery: ['poll'],
  },
]

/** Defined by a test after startup, to fire `notifications/events/list_changed`. */
export const LATE_DEFINITION: EventTypeDefinition = {
  name: LATE_TYPE,
  description: 'Defined after startup.',
  inputSchema: { type: 'object' },
  payloadSchema: PAYLOAD_SCHEMA,
}

/** Wraps `store` with cursors numbered by append order, stable across fixture processes. */
function createStableStore(store: EventStore): EventStore {
  const toOuter = new Map<string, string>()
  const toInner = new Map<string, string>()
  let count = 0

  const outer = (cursor: string | null): string | null => {
    return cursor == null ? null : (toOuter.get(cursor) ?? cursor)
  }
  const inner = (cursor: string | null): string | null => {
    return cursor == null ? null : (toInner.get(cursor) ?? cursor)
  }
  const outerEvent = (event: StoredEvent): StoredEvent => {
    return { ...event, cursor: outer(event.cursor) ?? event.cursor }
  }

  return {
    async append(occurrence: EventOccurrence) {
      const stored = await store.append(occurrence)
      count += 1
      toOuter.set(stored.cursor, `c${count}`)
      toInner.set(`c${count}`, stored.cursor)
      return outerEvent(stored)
    },
    async read(params) {
      const result = await store.read({ ...params, after: inner(params.after) })
      return { ...result, events: result.events.map(outerEvent), cursor: outer(result.cursor) }
    },
    tail(params) {
      return store.tail({ ...params, after: inner(params.after) }).pipeThrough(
        new TransformStream<StoredEvent, StoredEvent>({
          transform: (event, controller) => controller.enqueue(outerEvent(event)),
        }),
      )
    },
    async head(name) {
      return outer(await store.head(name))
    },
    async purge(name) {
      await store.purge?.(name)
    },
  }
}

export type EventsFixture = {
  catalog: EventCatalog
  extension: ServerExtension
  /** Server config without a transport: both revisions, the Events extension. */
  config: Omit<ServerConfig, 'transport'>
  /** Emits the next `tick` and `poll-only` pair. */
  tick: () => Promise<void>
  /** Ticks every `intervalMs`; returns a function that stops the timer. */
  startTicking: (intervalMs: number) => () => void
}

export function createEventsFixture(): EventsFixture {
  const catalog = createEventCatalog({
    types: TYPES,
    store: createStableStore(createMemoryEventStore()),
  })
  const extension = eventsServerExtension(catalog, { nextPollMs: NEXT_POLL_MS })
  let count = 0
  // Chained so overlapping timer callbacks still append in order.
  let pending = Promise.resolve()

  const tick = (): Promise<void> => {
    pending = pending.then(async () => {
      count += 1
      await catalog.emit(TICK_TYPE, { n: count }, { eventId: `${TICK_TYPE}-${count}` })
      await catalog.emit(POLL_ONLY_TYPE, { n: count }, { eventId: `${POLL_ONLY_TYPE}-${count}` })
    })
    return pending
  }

  return {
    catalog,
    extension,
    config: {
      name: 'events-fixture',
      version: '1.0.0',
      protocolVersions: ['2026-07-28', '2025-11-25'],
      extensions: [extension],
    },
    tick,
    startTicking: (intervalMs) => {
      const timer = setInterval(() => {
        void tick()
      }, intervalMs)
      return () => clearInterval(timer)
    },
  }
}
