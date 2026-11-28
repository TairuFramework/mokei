import { EVENTS_ERROR, type EventOccurrence } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { createRuntime } from '@sozai/runtime'

/** An occurrence as kept by an `EventStore`, with the cursor resuming after it. */
export type StoredEvent = EventOccurrence & { cursor: string }

export type EventStoreReadParams = {
  name: string
  /** Read the events after this cursor, or from the oldest retained event when `null`. */
  after: string | null
  /** ISO 8601 timestamp: skip occurrences whose `timestamp` is older. */
  notBefore?: string
  limit: number
}

export type EventStoreReadResult = {
  events: Array<StoredEvent>
  /** Cursor to resume after the returned events, or `null` when there is no position yet. */
  cursor: string | null
  /** Whether events after the requested cursor were dropped by retention or `notBefore`. */
  truncated: boolean
  hasMore: boolean
}

export type EventStoreTailParams = {
  name: string
  /** Replay the retained events after this cursor first, or from the oldest when `null`. */
  after: string | null
  /** ISO 8601 timestamp: skip replayed occurrences whose `timestamp` is older. */
  notBefore?: string
  signal: AbortSignal
}

/**
 * Generic event store, for custom backends. Cursors are opaque strings owned by the store. An
 * unknown or foreign cursor reads from the oldest retained event with `truncated: true`; it is
 * never an error. The store does not filter by subscription arguments.
 */
export type EventStore = {
  append(occurrence: EventOccurrence): Promise<StoredEvent>
  read(params: EventStoreReadParams): Promise<EventStoreReadResult>
  /**
   * The retained events after `after` (honoring `notBefore`), then the live appended events,
   * with no gap and no duplicate between the two. The stream ends when `signal` aborts.
   */
  tail(params: EventStoreTailParams): ReadableStream<StoredEvent>
  /** Current head cursor, for `cursor: null` ("from now"). */
  head(name: string): Promise<string | null>
}

export type MemoryEventStoreOptions = {
  /** Events retained per event type, also the bound of each tail. Default 1000. */
  maxEventsPerType?: number
  /** Retention by age, in milliseconds since append. Default 1 hour. */
  maxAgeMs?: number
}

export const DEFAULT_MAX_EVENTS_PER_TYPE = 1000
export const DEFAULT_MAX_EVENT_AGE_MS = 3_600_000

type Entry = { event: StoredEvent; seq: number; appendedAt: number }

type Tail = { push: (entry: Entry) => void }

type Stream = {
  entries: Array<Entry>
  /** Sequence of the newest evicted entry, 0 when none was. */
  evictedThrough: number
  /** Sequence of the newest appended entry, 0 when none was. */
  headSeq: number
  tails: Set<Tail>
}

type Position = { seq: number; known: boolean }

const CURSOR_SEQ = /^[1-9]\d*$/

/**
 * In-memory `EventStore`. Each event type keeps a ring of up to `maxEventsPerType` events,
 * pruned by `maxAgeMs` on append and read. Cursors encode a per-store epoch plus a monotonic
 * sequence. Each tail is bounded by `maxEventsPerType` unread events: a consumer falling further
 * behind errors its stream with `RESOURCE_EXHAUSTED` instead of growing memory.
 */
export function createMemoryEventStore(options: MemoryEventStoreOptions = {}): EventStore {
  const maxEventsPerType = options.maxEventsPerType ?? DEFAULT_MAX_EVENTS_PER_TYPE
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS
  const epoch = createRuntime().getRandomID()
  const streams = new Map<string, Stream>()
  let lastSeq = 0

  const toCursor = (seq: number): string => `${epoch}:${seq}`

  const getStream = (name: string): Stream => {
    let stream = streams.get(name)
    if (stream == null) {
      stream = { entries: [], evictedThrough: 0, headSeq: 0, tails: new Set() }
      streams.set(name, stream)
    }
    return stream
  }

  const evictFirst = (stream: Stream): void => {
    const evicted = stream.entries.shift()
    if (evicted != null) {
      stream.evictedThrough = evicted.seq
    }
  }

  const prune = (stream: Stream): void => {
    const oldest = Date.now() - maxAgeMs
    let oldestEntry = stream.entries[0]
    while (oldestEntry != null && oldestEntry.appendedAt < oldest) {
      evictFirst(stream)
      oldestEntry = stream.entries[0]
    }
  }

  const parse = (cursor: string | null): Position => {
    if (cursor == null) {
      return { seq: 0, known: true }
    }
    const separator = cursor.lastIndexOf(':')
    const seq = cursor.slice(separator + 1)
    if (separator < 0 || cursor.slice(0, separator) !== epoch || !CURSOR_SEQ.test(seq)) {
      return { seq: 0, known: false }
    }
    const value = Number(seq)
    return value <= lastSeq ? { seq: value, known: true } : { seq: 0, known: false }
  }

  /** The sequence a read or tail starts after: unknown cursors and `null` start at the oldest. */
  const startOf = (stream: Stream, after: string | null, position: Position): number => {
    return position.known && after != null ? position.seq : stream.evictedThrough
  }

  /**
   * Retained entries after `seq`, split into those `notBefore` keeps and the sequences of those it
   * skips.
   */
  const select = (stream: Stream, seq: number, notBefore: string | undefined) => {
    const after = stream.entries.filter((entry) => entry.seq > seq)
    const floor = notBefore == null ? Number.NaN : Date.parse(notBefore)
    if (Number.isNaN(floor)) {
      return { kept: after, skipped: [] }
    }
    const kept: Array<Entry> = []
    const skipped: Array<number> = []
    for (const entry of after) {
      if (Date.parse(entry.event.timestamp) < floor) {
        skipped.push(entry.seq)
      } else {
        kept.push(entry)
      }
    }
    return { kept, skipped }
  }

  return {
    async append(occurrence) {
      // Synchronous until the end so a concurrent tail never sees a half-appended event
      const stream = getStream(occurrence.name)
      lastSeq += 1
      const entry: Entry = {
        event: { ...occurrence, cursor: toCursor(lastSeq) },
        seq: lastSeq,
        appendedAt: Date.now(),
      }
      stream.entries.push(entry)
      stream.headSeq = entry.seq
      while (stream.entries.length > maxEventsPerType) {
        evictFirst(stream)
      }
      prune(stream)
      for (const tail of stream.tails) {
        tail.push(entry)
      }
      return entry.event
    },

    async read({ name, after, notBefore, limit }) {
      const stream = streams.get(name)
      const position = parse(after)
      if (stream == null) {
        return {
          events: [],
          cursor: position.known ? after : null,
          truncated: !position.known,
          hasMore: false,
        }
      }
      prune(stream)
      const start = startOf(stream, after, position)
      const { kept, skipped } = select(stream, start, notBefore)
      const events = kept.slice(0, Math.max(0, limit))
      // The position reached: after the last returned event or, with none returned, just before
      // the first event a tail with the same parameters would replay. Never ahead of that tail,
      // and past the events `notBefore` skips.
      const firstKept = kept[0]
      const reached =
        events.at(-1)?.seq ??
        (firstKept == null
          ? (skipped.at(-1) ?? start)
          : Math.max(start, ...skipped.filter((seq) => seq < firstKept.seq)))
      let cursor: string | null
      if (reached === start && position.known && after != null) {
        cursor = after
      } else {
        cursor = reached > 0 ? toCursor(reached) : null
      }
      return {
        events: events.map((entry) => entry.event),
        cursor,
        truncated:
          !position.known ||
          (after != null && stream.evictedThrough > position.seq) ||
          skipped.some((seq) => seq <= reached),
        hasMore: kept.length > events.length,
      }
    },

    tail({ name, after, notBefore, signal }) {
      let unregister = (): void => {}
      return new ReadableStream<StoredEvent>(
        {
          // Called synchronously by the constructor: the replay snapshot and the live
          // registration happen in the same turn, so no append falls between them.
          start(controller) {
            if (signal.aborted) {
              controller.close()
              return
            }
            const stream = getStream(name)
            prune(stream)
            const start = startOf(stream, after, parse(after))
            for (const entry of select(stream, start, notBefore).kept) {
              controller.enqueue(entry.event)
            }

            const tail: Tail = {
              push(entry) {
                if ((controller.desiredSize ?? 0) <= 0) {
                  unregister()
                  controller.error(
                    new RPCError({
                      code: EVENTS_ERROR.RESOURCE_EXHAUSTED,
                      message: `Event stream consumer for ${name} fell ${maxEventsPerType} events behind`,
                    }),
                  )
                  return
                }
                controller.enqueue(entry.event)
              },
            }
            const onAbort = (): void => {
              unregister()
              controller.close()
            }
            unregister = () => {
              stream.tails.delete(tail)
              signal.removeEventListener('abort', onAbort)
            }
            stream.tails.add(tail)
            signal.addEventListener('abort', onAbort, { once: true })
          },
          cancel() {
            unregister()
          },
        },
        new CountQueuingStrategy({ highWaterMark: maxEventsPerType }),
      )
    },

    async head(name) {
      const stream = streams.get(name)
      return stream == null || stream.headSeq === 0 ? null : toCursor(stream.headSeq)
    },
  }
}
