import { EVENTS_ERROR, type EventOccurrence } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { onAbort } from '@sozai/async'
import { EventEmitter } from '@sozai/event'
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
 * Generic event store for custom backends. Cursors are opaque. An unknown or foreign cursor reads
 * from the oldest retained event with `truncated: true`, never an error.
 */
export type EventStore = {
  append(occurrence: EventOccurrence): Promise<StoredEvent>
  read(params: EventStoreReadParams): Promise<EventStoreReadResult>
  /** Retained events after `after`, then live ones, no gap or duplicate. Ends on `signal` abort. */
  tail(params: EventStoreTailParams): ReadableStream<StoredEvent>
  /** Current head cursor, for `cursor: null` ("from now"). */
  head(name: string): Promise<string | null>
  /**
   * Drops every retained event of `name` and ends its tails; called when the type is removed. Old
   * cursors then read only later events, with `truncated: true`. Without it, a re-defined type
   * replays old events. The catalog does not await it: events emitted while it runs may be purged.
   */
  purge?(name: string): void | Promise<void>
}

export type MemoryEventStoreOptions = {
  /** Events retained per event type, also how far a tail consumer may fall behind. Default 1000. */
  maxEventsPerType?: number
  /** Retention by age in ms. Default 1 hour. Pruned lazily, so idle types keep them. */
  maxAgeMs?: number
}

export const DEFAULT_MAX_EVENTS_PER_TYPE = 1000
export const DEFAULT_MAX_EVENT_AGE_MS = 3_600_000

type Entry = { event: StoredEvent; seq: number; appendedAt: number }

/** Listeners run synchronously, so a tail sees an eviction before its next pull. */
type StreamEvents = { appended: undefined; evicted: Entry; purged: undefined }

type Stream = {
  entries: Array<Entry>
  /** Sequence of the newest evicted entry, 0 when none was. */
  evictedThrough: number
  /** Sequence of the newest appended entry, 0 when none was. */
  headSeq: number
  events: EventEmitter<StreamEvents>
}

type Position = { seq: number; known: boolean }

const CURSOR_SEQ = /^[1-9]\d*$/

/**
 * In-memory `EventStore`: a ring of up to `maxEventsPerType` events per type, pruned by `maxAgeMs`
 * on append, read and tail. Tails buffer nothing: a consumer whose next event is evicted errors
 * with `RESOURCE_EXHAUSTED`.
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
      stream = { entries: [], evictedThrough: 0, headSeq: 0, events: new EventEmitter() }
      streams.set(name, stream)
    }
    return stream
  }

  const evictFirst = (stream: Stream): void => {
    const evicted = stream.entries.shift()
    if (evicted != null) {
      stream.evictedThrough = evicted.seq
      stream.events.fire('evicted', evicted)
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

  /** The first retained entry after `seq`, by binary search over the ordered ring. */
  const firstAfter = (stream: Stream, seq: number): Entry | undefined => {
    let low = 0
    let high = stream.entries.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((stream.entries[middle]?.seq ?? 0) <= seq) {
        low = middle + 1
      } else {
        high = middle
      }
    }
    return stream.entries[low]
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

  /** Retained entries after `seq`: those `notBefore` keeps, and the sequences it skips. */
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
      stream.events.fire('appended')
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
      // Never ahead of a same-parameter tail's replay; past events `notBefore` skips.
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
      const stream = getStream(name)
      prune(stream)
      // Position = last event delivered or skipped; replay and live read the same way: no seam.
      let position = startOf(stream, after, parse(after))
      // `notBefore` applies to the replay: the events retained when the tail opens.
      const replayThrough = stream.headSeq
      const floor = notBefore == null ? Number.NaN : Date.parse(notBefore)
      const skips = (entry: Entry): boolean => {
        return (
          entry.seq <= replayThrough &&
          !Number.isNaN(floor) &&
          Date.parse(entry.event.timestamp) < floor
        )
      }

      // Aborted once the tail ends: drops its listeners and releases a pending pull.
      const ended = new AbortController()
      let controller: ReadableStreamDefaultController<StoredEvent> | null = null
      const finish = (error?: RPCError): void => {
        if (ended.signal.aborted) {
          return
        }
        ended.abort()
        if (error == null) {
          controller?.close()
        } else {
          controller?.error(error)
        }
      }
      return new ReadableStream<StoredEvent>(
        {
          start(streamController) {
            controller = streamController
            if (signal.aborted) {
              finish()
              return
            }
            const listening = { signal: ended.signal }
            stream.events.on('purged', () => finish(), listening)
            stream.events.on(
              'evicted',
              (entry) => {
                if (entry.seq > position && !skips(entry)) {
                  finish(
                    new RPCError({
                      code: EVENTS_ERROR.RESOURCE_EXHAUSTED,
                      message: `Event stream consumer for ${name} fell behind the retained events`,
                    }),
                  )
                }
              },
              listening,
            )
            const offSignal = onAbort(signal, () => finish())
            onAbort(ended.signal, offSignal)
          },
          async pull(streamController) {
            while (!ended.signal.aborted) {
              prune(stream)
              const next = ended.signal.aborted ? undefined : firstAfter(stream, position)
              if (next == null) {
                await stream.events.once('appended', { signal: ended.signal }).catch(() => {})
                continue
              }
              position = next.seq
              if (!skips(next)) {
                streamController.enqueue(next.event)
                return
              }
            }
          },
          cancel() {
            ended.abort()
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      )
    },

    async purge(name) {
      const stream = streams.get(name)
      if (stream == null) {
        return
      }
      // Kept: `evictedThrough` truncates old cursors; store-wide `lastSeq` keeps them monotonic.
      stream.entries = []
      stream.evictedThrough = stream.headSeq
      stream.events.fire('purged')
    },

    async head(name) {
      const stream = streams.get(name)
      return stream == null || stream.headSeq === 0 ? null : toCursor(stream.headSeq)
    },
  }
}
