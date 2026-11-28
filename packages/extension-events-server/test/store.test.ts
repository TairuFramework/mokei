import { EVENTS_ERROR, type EventOccurrence } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createMemoryEventStore, type StoredEvent } from '../src/store.js'

let counter = 0

function occurrence(name = 'test.event', timestamp?: string): EventOccurrence {
  counter += 1
  return {
    eventId: `id-${counter}`,
    name,
    timestamp: timestamp ?? new Date().toISOString(),
    data: { n: counter },
  }
}

async function readAll(
  reader: ReadableStreamDefaultReader<StoredEvent>,
  count: number,
): Promise<Array<StoredEvent>> {
  const events: Array<StoredEvent> = []
  while (events.length < count) {
    const next = await reader.read()
    if (next.done) {
      break
    }
    events.push(next.value)
  }
  return events
}

function sequence(cursor: string): number {
  return Number(cursor.slice(cursor.lastIndexOf(':') + 1))
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createMemoryEventStore', () => {
  test('append assigns increasing cursors', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence())
    const second = await store.append(occurrence())
    const other = await store.append(occurrence('other.event'))
    expect(first.cursor).toMatch(/^.+:\d+$/)
    expect(sequence(second.cursor)).toBeGreaterThan(sequence(first.cursor))
    expect(sequence(other.cursor)).toBeGreaterThan(sequence(second.cursor))
    expect(first.eventId).toBe(`id-${counter - 2}`)
  })

  test('read after cursor returns later events in order', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence())
    const second = await store.append(occurrence())
    await store.append(occurrence('other.event'))
    const third = await store.append(occurrence())
    const result = await store.read({ name: 'test.event', after: first.cursor, limit: 10 })
    expect(result.events.map((event) => event.cursor)).toEqual([second.cursor, third.cursor])
    expect(result.cursor).toBe(third.cursor)
    expect(result.truncated).toBe(false)
    expect(result.hasMore).toBe(false)

    const all = await store.read({ name: 'test.event', after: null, limit: 10 })
    expect(all.events.map((event) => event.cursor)).toEqual([
      first.cursor,
      second.cursor,
      third.cursor,
    ])
    expect(all.truncated).toBe(false)
  })

  test('read with nothing after the cursor keeps the cursor', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence())
    const result = await store.read({ name: 'test.event', after: first.cursor, limit: 10 })
    expect(result).toEqual({ events: [], cursor: first.cursor, truncated: false, hasMore: false })
    const empty = await store.read({ name: 'missing', after: null, limit: 10 })
    expect(empty).toEqual({ events: [], cursor: null, truncated: false, hasMore: false })
  })

  test('limit sets hasMore', async () => {
    const store = createMemoryEventStore()
    const appended: Array<StoredEvent> = []
    for (let i = 0; i < 5; i++) {
      appended.push(await store.append(occurrence()))
    }
    const page = await store.read({ name: 'test.event', after: null, limit: 2 })
    expect(page.events.map((event) => event.cursor)).toEqual([
      appended[0]?.cursor,
      appended[1]?.cursor,
    ])
    expect(page.cursor).toBe(appended[1]?.cursor)
    expect(page.hasMore).toBe(true)
    const rest = await store.read({ name: 'test.event', after: page.cursor, limit: 3 })
    expect(rest.events).toHaveLength(3)
    expect(rest.hasMore).toBe(false)
  })

  test('limit 0 returns the start position without events', async () => {
    const store = createMemoryEventStore({ maxEventsPerType: 2 })
    const first = await store.append(occurrence())
    const second = await store.append(occurrence())
    const valid = await store.read({ name: 'test.event', after: first.cursor, limit: 0 })
    expect(valid).toEqual({ events: [], cursor: first.cursor, truncated: false, hasMore: true })
    const fresh = await store.read({ name: 'test.event', after: null, limit: 0 })
    expect(fresh).toEqual({ events: [], cursor: null, truncated: false, hasMore: true })

    await store.append(occurrence()) // evicts first
    const evicted = await store.read({ name: 'test.event', after: null, limit: 0 })
    // Positioned just before the oldest retained event, never ahead of what tail replays
    expect(evicted.cursor).toBe(first.cursor)
    expect(evicted.events).toEqual([])
    const unknown = await store.read({ name: 'test.event', after: 'foreign:1', limit: 0 })
    expect(unknown.cursor).toBe(first.cursor)
    expect(unknown.truncated).toBe(true)
    const next = await store.read({ name: 'test.event', after: evicted.cursor, limit: 10 })
    expect(next.events[0]?.cursor).toBe(second.cursor)
  })

  test('retention by count sets truncated for an evicted cursor', async () => {
    const store = createMemoryEventStore({ maxEventsPerType: 2 })
    const first = await store.append(occurrence())
    const second = await store.append(occurrence())
    const third = await store.append(occurrence())
    const fourth = await store.append(occurrence())
    // first and second evicted: events after first were dropped
    const stale = await store.read({ name: 'test.event', after: first.cursor, limit: 10 })
    expect(stale.truncated).toBe(true)
    expect(stale.events.map((event) => event.cursor)).toEqual([third.cursor, fourth.cursor])
    // the cursor of the last evicted event lost nothing after it
    const boundary = await store.read({ name: 'test.event', after: second.cursor, limit: 10 })
    expect(boundary.truncated).toBe(false)
    expect(boundary.events.map((event) => event.cursor)).toEqual([third.cursor, fourth.cursor])
  })

  test('retention by age prunes old events', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const store = createMemoryEventStore({ maxAgeMs: 1000 })
    const first = await store.append(occurrence())
    vi.setSystemTime(new Date('2026-01-01T00:00:00.500Z'))
    const second = await store.append(occurrence())
    vi.setSystemTime(new Date('2026-01-01T00:00:01.200Z'))
    const result = await store.read({ name: 'test.event', after: null, limit: 10 })
    expect(result.events.map((event) => event.cursor)).toEqual([second.cursor])
    const fromFirst = await store.read({ name: 'test.event', after: first.cursor, limit: 10 })
    expect(fromFirst.truncated).toBe(false)
  })

  test('notBefore past the cursor sets truncated', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence('test.event', '2026-01-01T00:00:00.000Z'))
    await store.append(occurrence('test.event', '2026-01-01T00:00:01.000Z'))
    const third = await store.append(occurrence('test.event', '2026-01-01T00:00:03.000Z'))
    const result = await store.read({
      name: 'test.event',
      after: first.cursor,
      notBefore: '2026-01-01T00:00:02.000Z',
      limit: 10,
    })
    expect(result.truncated).toBe(true)
    expect(result.events.map((event) => event.cursor)).toEqual([third.cursor])

    const inside = await store.read({
      name: 'test.event',
      after: first.cursor,
      notBefore: '2026-01-01T00:00:00.500Z',
      limit: 10,
    })
    expect(inside.truncated).toBe(false)
    expect(inside.events).toHaveLength(2)
  })

  test('notBefore sets truncated only for the page that passes a skipped event', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence('test.event', '2026-01-01T00:00:05.000Z'))
    const second = await store.append(occurrence('test.event', '2026-01-01T00:00:05.000Z'))
    await store.append(occurrence('test.event', '2026-01-01T00:00:00.000Z'))
    const fourth = await store.append(occurrence('test.event', '2026-01-01T00:00:05.000Z'))
    const notBefore = '2026-01-01T00:00:02.000Z'
    const page = await store.read({ name: 'test.event', after: first.cursor, notBefore, limit: 1 })
    expect(page.events.map((event) => event.cursor)).toEqual([second.cursor])
    expect(page.truncated).toBe(false)
    expect(page.hasMore).toBe(true)
    const rest = await store.read({ name: 'test.event', after: page.cursor, notBefore, limit: 1 })
    expect(rest.events.map((event) => event.cursor)).toEqual([fourth.cursor])
    expect(rest.truncated).toBe(true)
    expect(rest.hasMore).toBe(false)
  })

  test('notBefore skipping every event advances the cursor past them', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence('test.event', '2026-01-01T00:00:00.000Z'))
    const second = await store.append(occurrence('test.event', '2026-01-01T00:00:01.000Z'))
    const result = await store.read({
      name: 'test.event',
      after: first.cursor,
      notBefore: '2026-01-01T00:00:02.000Z',
      limit: 10,
    })
    expect(result).toEqual({ events: [], cursor: second.cursor, truncated: true, hasMore: false })
    const next = await store.read({
      name: 'test.event',
      after: result.cursor,
      notBefore: '2026-01-01T00:00:02.000Z',
      limit: 10,
    })
    expect(next.truncated).toBe(false)
  })

  test('unknown epoch cursor reads from oldest with truncated', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence())
    const second = await store.append(occurrence())
    for (const after of ['foreign:1', 'not-a-cursor', `${first.cursor}x`, '']) {
      const result = await store.read({ name: 'test.event', after, limit: 10 })
      expect(result.truncated).toBe(true)
      expect(result.events.map((event) => event.cursor)).toEqual([first.cursor, second.cursor])
    }
    // A forged sequence beyond the last issued one is unknown too
    const epoch = first.cursor.slice(0, first.cursor.lastIndexOf(':'))
    const forged = await store.read({ name: 'test.event', after: `${epoch}:999`, limit: 10 })
    expect(forged.truncated).toBe(true)
    expect(forged.events).toHaveLength(2)
  })

  test('cursor from another name reads events after its position', async () => {
    const store = createMemoryEventStore()
    const before = await store.append(occurrence())
    const other = await store.append(occurrence('other.event'))
    const after = await store.append(occurrence())
    const result = await store.read({ name: 'test.event', after: other.cursor, limit: 10 })
    expect(result.truncated).toBe(false)
    expect(result.events.map((event) => event.cursor)).toEqual([after.cursor])
    expect(before.cursor).not.toBe(after.cursor)
  })

  test('head returns latest cursor or null when empty', async () => {
    const store = createMemoryEventStore()
    expect(await store.head('test.event')).toBeNull()
    await store.append(occurrence())
    const latest = await store.append(occurrence())
    await store.append(occurrence('other.event'))
    expect(await store.head('test.event')).toBe(latest.cursor)
  })

  test('tail delivers appended events after the cursor', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence())
    const second = await store.append(occurrence())
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: first.cursor, signal: controller.signal })
      .getReader()
    const third = await store.append(occurrence())
    await store.append(occurrence('other.event'))
    const fourth = await store.append(occurrence())
    const events = await readAll(reader, 3)
    expect(events.map((event) => event.cursor)).toEqual([
      second.cursor,
      third.cursor,
      fourth.cursor,
    ])
    controller.abort()
  })

  test('tail honors notBefore in the replay', async () => {
    const store = createMemoryEventStore()
    await store.append(occurrence('test.event', '2026-01-01T00:00:00.000Z'))
    const recent = await store.append(occurrence('test.event', '2026-01-01T00:00:05.000Z'))
    const controller = new AbortController()
    const reader = store
      .tail({
        name: 'test.event',
        after: null,
        notBefore: '2026-01-01T00:00:01.000Z',
        signal: controller.signal,
      })
      .getReader()
    const live = await store.append(occurrence())
    const events = await readAll(reader, 2)
    expect(events.map((event) => event.cursor)).toEqual([recent.cursor, live.cursor])
    controller.abort()
  })

  test('tail replay/live seam has no gap and no duplicate', async () => {
    const store = createMemoryEventStore()
    const appended: Array<Promise<StoredEvent>> = []
    for (let i = 0; i < 5; i++) {
      appended.push(store.append(occurrence()))
    }
    const [start] = await Promise.all(appended)
    // Not awaited: appended concurrently with opening the tail
    appended.push(store.append(occurrence()))
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: start?.cursor ?? null, signal: controller.signal })
      .getReader()
    appended.push(store.append(occurrence()))
    appended.push(store.append(occurrence()))

    const received: Array<StoredEvent> = []
    // Interleave reads of the replay with more appends
    for (let i = 0; i < 4; i++) {
      const next = await reader.read()
      if (!next.done) {
        received.push(next.value)
      }
      appended.push(store.append(occurrence()))
    }
    const all = await Promise.all(appended)
    received.push(...(await readAll(reader, all.length - 1 - received.length)))

    const expected = all.slice(1).map((event) => event.cursor)
    const cursors = received.map((event) => event.cursor)
    expect(cursors).toEqual(expected)
    expect(new Set(cursors).size).toBe(cursors.length)
    const sequences = cursors.map(sequence)
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b))
    controller.abort()
  })

  test('tail ends on abort', async () => {
    const store = createMemoryEventStore()
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: null, signal: controller.signal })
      .getReader()
    const pending = reader.read()
    controller.abort()
    await expect(pending).resolves.toEqual({ done: true, value: undefined })
    // Appends after the tail ended still succeed
    await expect(store.append(occurrence())).resolves.toBeDefined()

    const aborted = new AbortController()
    aborted.abort()
    const closed = store
      .tail({ name: 'test.event', after: null, signal: aborted.signal })
      .getReader()
    await expect(closed.read()).resolves.toEqual({ done: true, value: undefined })
  })

  test('tail cancel by the consumer unregisters it', async () => {
    const store = createMemoryEventStore({ maxEventsPerType: 1 })
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: null, signal: controller.signal })
      .getReader()
    await reader.cancel()
    for (let i = 0; i < 3; i++) {
      await expect(store.append(occurrence())).resolves.toBeDefined()
    }
  })

  test('purge drops the retained events: an old cursor reads only later events', async () => {
    const store = createMemoryEventStore()
    const first = await store.append(occurrence())
    await store.append(occurrence())
    await store.purge?.('test.event')
    const before = await store.read({ name: 'test.event', after: first.cursor, limit: 10 })
    expect(before.events).toEqual([])
    expect(before.truncated).toBe(true)
    expect((await store.read({ name: 'test.event', after: null, limit: 10 })).events).toEqual([])
    const later = await store.append(occurrence())
    const after = await store.read({ name: 'test.event', after: first.cursor, limit: 10 })
    expect(after.events.map((event) => event.eventId)).toEqual([later.eventId])
    expect(after.truncated).toBe(true)
    // Cursors stay monotonic across a purge.
    expect(sequence(later.cursor)).toBeGreaterThan(sequence(first.cursor))
  })

  test('purge ends the open tails of that type only', async () => {
    const store = createMemoryEventStore()
    const controller = new AbortController()
    const purged = store
      .tail({ name: 'test.event', after: null, signal: controller.signal })
      .getReader()
    const kept = store.tail({ name: 'other.event', after: null, signal: controller.signal })
    const keptReader = kept.getReader()
    const pending = purged.read()
    await store.purge?.('test.event')
    await expect(pending).resolves.toEqual({ done: true, value: undefined })
    const other = await store.append(occurrence('other.event'))
    expect((await keptReader.read()).value?.eventId).toBe(other.eventId)
    controller.abort()
  })

  test('purge of an unknown type is a no-op', async () => {
    const store = createMemoryEventStore()
    await expect(Promise.resolve(store.purge?.('never.seen'))).resolves.toBeUndefined()
    expect(await store.head('never.seen')).toBeNull()
  })

  test('slow tail consumer errors instead of growing memory', async () => {
    const store = createMemoryEventStore()
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: null, signal: controller.signal })
      .getReader()
    for (let i = 0; i < 1001; i++) {
      await store.append(occurrence())
    }
    const error = await reader.read().then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(RPCError)
    expect((error as RPCError).code).toBe(EVENTS_ERROR.RESOURCE_EXHAUSTED)
    // The store keeps accepting appends after the tail errored
    await expect(store.append(occurrence())).resolves.toBeDefined()
  })

  test('a tail opened over a full ring survives a live append and delivers every event', async () => {
    const store = createMemoryEventStore()
    const appended: Array<StoredEvent> = []
    for (let i = 0; i < 1000; i++) {
      appended.push(await store.append(occurrence()))
    }
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: null, signal: controller.signal })
      .getReader()
    // Reading has started, so the live append evicts an event already delivered
    const received = await readAll(reader, 1)
    appended.push(await store.append(occurrence()))
    received.push(...(await readAll(reader, 1000)))
    expect(received.map((event) => event.cursor)).toEqual(appended.map((event) => event.cursor))
    controller.abort()
  })

  test('a slow consumer of a large replay is safe until its position is evicted', async () => {
    const store = createMemoryEventStore({ maxEventsPerType: 10 })
    for (let i = 0; i < 10; i++) {
      await store.append(occurrence())
    }
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: null, signal: controller.signal })
      .getReader()
    // Opening a tail over a full ring buffers nothing and errors nothing
    const replayed = await readAll(reader, 5)
    expect(replayed).toHaveLength(5)
    // Five evictions only drop events already read
    for (let i = 0; i < 5; i++) {
      await store.append(occurrence())
    }
    expect(await readAll(reader, 3)).toHaveLength(3)
    // The consumer stops reading: the fourth eviction drops its next unread event
    for (let i = 0; i < 4; i++) {
      await store.append(occurrence())
    }
    const error = await reader.read().then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(RPCError)
    expect((error as RPCError).code).toBe(EVENTS_ERROR.RESOURCE_EXHAUSTED)
  })

  test('a tail that never reads errors once its position is evicted', async () => {
    const store = createMemoryEventStore({ maxEventsPerType: 3 })
    for (let i = 0; i < 3; i++) {
      await store.append(occurrence())
    }
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: null, signal: controller.signal })
      .getReader()
    await store.append(occurrence())
    const error = await reader.read().then(
      () => null,
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(RPCError)
    expect((error as RPCError).code).toBe(EVENTS_ERROR.RESOURCE_EXHAUSTED)
  })

  test('an unread event aging out errors the tail', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const store = createMemoryEventStore({ maxAgeMs: 1000 })
    await store.append(occurrence())
    const controller = new AbortController()
    const reader = store
      .tail({ name: 'test.event', after: null, signal: controller.signal })
      .getReader()
    vi.setSystemTime(new Date('2026-01-01T00:00:02Z'))
    await expect(reader.read()).rejects.toBeInstanceOf(RPCError)
  })
})
