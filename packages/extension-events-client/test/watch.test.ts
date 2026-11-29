import { EVENTS_ERROR } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { RetryExhaustedError } from '@sozai/async'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { EventsWatchError } from '../src/index.js'
import {
  advance,
  collect,
  disposeAll,
  eventIDs,
  eventType,
  fakeSetup,
  frames,
  ORDER,
  realSetup,
  sentCursors,
  settle,
  until,
} from './support.js'

function pollResult(
  events: Array<string>,
  cursor: string | null,
  extra: { hasMore?: boolean; nextPollMs?: number; truncated?: boolean } = {},
) {
  return {
    events: events.map((eventId) => ({
      eventId,
      name: 'ticks',
      timestamp: '2026-11-28T00:00:00.000Z',
      data: {},
    })),
    cursor,
    truncated: extra.truncated ?? false,
    hasMore: extra.hasMore ?? false,
    nextPollMs: extra.nextPollMs ?? 5_000,
  }
}

function scriptedPoll(results: Array<unknown>) {
  let index = 0
  return () => {
    const next = results[Math.min(index++, results.length - 1)]
    if (next instanceof Error) throw next
    return next
  }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await disposeAll()
})

describe('watch: mode selection', () => {
  test('auto picks stream when push is listed, else poll', async () => {
    const pushed = fakeSetup({ types: [eventType('ticks', ['poll', 'push'])] })
    const first = collect(pushed.events.watch({ name: 'ticks' }))
    await pushed.stream(0)
    expect(pushed.requests('events/poll')).toHaveLength(0)
    await first.reader.cancel()

    const polled = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: scriptedPoll([pollResult([], 'c0')]),
    })
    const second = collect(polled.events.watch({ name: 'ticks' }))
    await until(() => polled.requests('events/poll').length === 1)
    expect(polled.requests('events/stream')).toHaveLength(0)
    await second.reader.cancel()
  })

  test('a local refusal ends the watch with EventsWatchError', async () => {
    const { events, requests } = fakeSetup({ clientEvents: false })
    const watched = collect(events.watch({ name: 'ticks' }))
    await watched.finished
    expect(watched.failure).toBeInstanceOf(EventsWatchError)
    const failure = watched.failure as EventsWatchError
    expect(typeof failure.code).toBe('number')
    expect(failure.cause).toBeInstanceOf(Error)
    expect(failure.cause).not.toBeInstanceOf(EventsWatchError)
    expect(requests('events/list')).toHaveLength(0)
  })

  test('a transient events/list failure yields an error item and retries with backoff', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    let lists = 0
    const { events, stream, requests } = fakeSetup({
      list: () => {
        if (lists++ === 0) throw new RPCError({ code: -32603, message: 'Catalog down' })
        return undefined
      },
    })
    const watched = collect(events.watch({ name: 'ticks' }))
    await until(() => watched.items.length === 1)
    expect(watched.items[0]).toEqual({
      type: 'error',
      error: { code: -32603, message: 'Catalog down' },
    })
    await advance(499)
    await settle()
    expect(requests('events/list')).toHaveLength(1)
    await advance(1)
    await stream(0)
    expect(requests('events/list')).toHaveLength(2)
    expect(watched.failure).toBeUndefined()
    await watched.reader.cancel()
  })

  test('explicit unsupported mode fails with -32026 before any events request', async () => {
    const { events, requests } = fakeSetup({
      types: [eventType('polled', ['poll']), eventType('pushed', ['push'])],
    })
    const stream = collect(events.watch({ name: 'polled', mode: 'stream' }))
    await stream.finished
    expect(stream.failure).toBeInstanceOf(EventsWatchError)
    expect(stream.failure).toMatchObject({ code: EVENTS_ERROR.UNSUPPORTED })

    const poll = collect(events.watch({ name: 'pushed', mode: 'poll' }))
    await poll.finished
    expect(poll.failure).toMatchObject({ code: EVENTS_ERROR.UNSUPPORTED })

    const unknown = collect(events.watch({ name: 'missing' }))
    await unknown.finished
    expect(unknown.failure).toMatchObject({ code: EVENTS_ERROR.NOT_FOUND })

    expect(requests('events/stream')).toHaveLength(0)
    expect(requests('events/poll')).toHaveLength(0)
  })
})

describe('watch: poll pacing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  test('poll mode polls again immediately on hasMore', async () => {
    const { events, sent, requests } = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: scriptedPoll([
        pollResult(['e1'], 'c1', { hasMore: true }),
        pollResult(['e2'], 'c2', { nextPollMs: 5_000 }),
        pollResult([], 'c2'),
      ]),
    })
    const watched = collect(events.watch({ name: 'ticks', cursor: 'c0' }))
    await until(() => requests('events/poll').length === 2)
    await settle()
    expect(requests('events/poll')).toHaveLength(2)
    expect(sentCursors(sent, 'events/poll')).toEqual(['c0', 'c1'])
    expect(watched.items).toEqual([
      { type: 'event', event: expect.objectContaining({ eventId: 'e1' }), cursor: 'c1' },
      { type: 'event', event: expect.objectContaining({ eventId: 'e2' }), cursor: 'c2' },
    ])
    await watched.reader.cancel()
  })

  test('poll mode waits max(nextPollMs, 1000)', async () => {
    const { events, requests } = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: scriptedPoll([
        pollResult([], 'c1', { nextPollMs: 5_000 }),
        pollResult([], 'c2', { nextPollMs: 10 }),
        pollResult([], 'c3'),
      ]),
    })
    const watched = collect(events.watch({ name: 'ticks' }))
    await until(() => requests('events/poll').length === 1)
    await advance(4_999)
    await settle()
    expect(requests('events/poll')).toHaveLength(1)
    await advance(1)
    await until(() => requests('events/poll').length === 2)
    await settle()
    await advance(999)
    await settle()
    expect(requests('events/poll')).toHaveLength(2)
    await advance(1)
    await until(() => requests('events/poll').length === 3)
    await watched.reader.cancel()
  })

  test('hasMore with an unchanged cursor waits the poll floor', async () => {
    const { events, requests } = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: scriptedPoll([pollResult([], 'c0', { hasMore: true })]),
    })
    const watched = collect(events.watch({ name: 'ticks', cursor: 'c0' }))
    await until(() => requests('events/poll').length === 1)
    await advance(999)
    await settle()
    expect(requests('events/poll')).toHaveLength(1)
    await advance(1)
    await until(() => requests('events/poll').length === 2)
    await watched.reader.cancel()
  })

  test('earlier events of a poll batch carry the cursor before the batch', async () => {
    const { events } = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: scriptedPoll([pollResult(['e1', 'e2'], 'c2'), pollResult([], 'c2')]),
    })
    const watched = collect(events.watch({ name: 'ticks', cursor: 'c0' }))
    await until(() => watched.items.length === 2)
    expect(watched.items.map((item) => item.type === 'event' && item.cursor)).toEqual(['c0', 'c2'])
    await watched.reader.cancel()
  })
})

describe('watch: reconnects and gaps', () => {
  test('stream reconnects with last cursor after heartbeat silence of 3× heartbeatMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { events, stream, sent } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks', cursor: 'c0' }))
    const first = await stream(0)
    await first.write(...frames.active('c0', 5_000))
    await first.write(...frames.event('e1', 'c1'))
    await settle()
    await advance(14_999)
    await settle()
    expect(sentCursors(sent, 'events/stream')).toEqual(['c0'])
    await advance(1)
    await settle()
    await advance(1)
    const second = await stream(1)
    expect(first.request.signal.aborted).toBe(true)
    expect(sentCursors(sent, 'events/stream')).toEqual(['c0', 'c1'])
    await second.write(...frames.active('c1', 5_000))
    await second.write(...frames.event('e2', 'c2'))
    await until(() => watched.items.length === 2)
    expect(eventIDs(watched.items)).toEqual(['e1', 'e2'])
    await watched.reader.cancel()
  })

  test('reconnect backoff is full-jitter within [0, min(30000, 1000·2^n)]', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const delays = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000]
    for (const [index, delay] of delays.entries()) {
      await (await stream(index)).writer.close()
      await settle()
      await advance(delay - 1)
      await settle()
      expect(streams).toHaveLength(index + 1)
      await advance(1)
      await stream(index + 1)
    }
    await watched.reader.cancel()
  })

  test('consecutive stream failures end the watch at maxAttempts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks', maxAttempts: 2 }))
    await (await stream(0)).writer.close()
    await settle()
    await advance(500)
    await (await stream(1)).writer.close()
    await watched.finished
    expect(streams).toHaveLength(2)
    expect(watched.failure).toBeInstanceOf(EventsWatchError)
    const failure = watched.failure as EventsWatchError
    expect(failure.code).toBe(-32603)
    expect(failure.cause).toBeInstanceOf(RetryExhaustedError)
    expect((failure.cause as RetryExhaustedError).attempts).toBe(2)
  })

  test('a failed poll ends the watch at maxAttempts with the error as cause', async () => {
    const boom = new RPCError({ code: -32603, message: 'Store down' })
    const { events, requests } = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: () => {
        throw boom
      },
    })
    const watched = collect(events.watch({ name: 'ticks', maxAttempts: 1 }))
    await watched.finished
    expect(requests('events/poll')).toHaveLength(1)
    expect(watched.items).toEqual([
      { type: 'error', error: { code: -32603, message: 'Store down' } },
    ])
    const exhausted = (watched.failure as EventsWatchError).cause as RetryExhaustedError
    expect(exhausted.reason).toBe('attempts')
    expect((exhausted.cause as RPCError).message).toBe('Store down')
  })

  test('maxAttempts outside 1 to 100 is rejected', () => {
    const { events } = fakeSetup()
    expect(() => events.watch({ name: 'ticks', maxAttempts: 0 })).toThrow(RangeError)
    expect(() => events.watch({ name: 'ticks', maxAttempts: 101 })).toThrow(RangeError)
  })

  test('backoff resets once an event or heartbeat arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    await (await stream(0)).writer.close()
    await settle()
    await advance(500)
    const second = await stream(1)
    await second.write(...frames.active('c0'))
    await second.write(...frames.heartbeat('c0'))
    await second.writer.close()
    await settle()
    await advance(499)
    await settle()
    expect(streams).toHaveLength(2)
    await advance(1)
    await stream(2)
    await watched.reader.cancel()
  })

  test('truncated yields a gap item', async () => {
    // A restarted server does not know the cursor: it replays what it retains, flagged truncated.
    const { events, catalog } = realSetup()
    await catalog.emit(ORDER.name, { orderId: 'o-1' }, { eventId: 'e1' })
    await catalog.emit(ORDER.name, { orderId: 'o-2' }, { eventId: 'e2' })

    const streamed = collect(
      events.watch({ name: ORDER.name, cursor: 'from-another-server', mode: 'stream' }),
    )
    await until(() => streamed.items.length === 3)
    expect(streamed.items[0]).toMatchObject({ type: 'gap' })
    expect(eventIDs(streamed.items)).toEqual(['e1', 'e2'])
    expect(streamed.items[1]).toEqual({
      type: 'event',
      event: {
        eventId: 'e1',
        name: ORDER.name,
        timestamp: expect.any(String),
        data: { orderId: 'o-1' },
      },
      cursor: expect.any(String),
    })
    await streamed.reader.cancel()

    const polled = collect(
      events.watch({ name: ORDER.name, cursor: 'from-another-server', mode: 'poll' }),
    )
    await until(() => polled.items.length === 3)
    expect(polled.items[0]).toEqual({ type: 'gap', cursor: 'from-another-server' })
    expect(eventIDs(polled.items)).toEqual(['e1', 'e2'])
    await polled.reader.cancel()
  })

  test('terminated with ResourceExhausted reconnects from the last cursor', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { events, stream, sent } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    await first.write(...frames.event('e1', 'c1'))
    await first.write(...frames.terminated(EVENTS_ERROR.RESOURCE_EXHAUSTED, 'Too slow'))
    await settle()
    await advance(500)
    const second = await stream(1)
    expect(sentCursors(sent, 'events/stream')).toEqual([null, 'c1'])
    await second.write(...frames.active('c5', 5_000, true))
    await second.write(...frames.event('e6', 'c6'))
    await until(() => watched.items.length === 3)
    expect(watched.items).toEqual([
      expect.objectContaining({ type: 'event', cursor: 'c1' }),
      { type: 'gap', cursor: 'c5' },
      expect.objectContaining({ type: 'event', cursor: 'c6' }),
    ])
    expect(watched.failure).toBeUndefined()
    await watched.reader.cancel()
  })

  test('terminated with any other code ends watch with EventsWatchError and no reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    await first.write(...frames.terminated(EVENTS_ERROR.NOT_FOUND, 'Event type removed'))
    await watched.finished
    expect(watched.failure).toBeInstanceOf(EventsWatchError)
    expect(watched.failure).toMatchObject({
      code: EVENTS_ERROR.NOT_FOUND,
      message: 'Event type removed',
    })
    await advance(60_000)
    await settle()
    expect(streams).toHaveLength(1)
  })

  test('terminated as the first frame, before active, is fatal for other codes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.terminated(EVENTS_ERROR.FORBIDDEN, 'Not allowed'))
    await watched.finished
    expect(watched.failure).toBeInstanceOf(EventsWatchError)
    expect(watched.failure).toMatchObject({ code: EVENTS_ERROR.FORBIDDEN })
    await advance(60_000)
    await settle()
    expect(streams).toHaveLength(1)
  })

  test('terminated with ResourceExhausted as the first frame reconnects', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { events, stream, sent } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks', cursor: 'c3' }))
    const first = await stream(0)
    await first.write(...frames.terminated(EVENTS_ERROR.RESOURCE_EXHAUSTED, 'Too slow'))
    await settle()
    await advance(500)
    await stream(1)
    expect(sentCursors(sent, 'events/stream')).toEqual(['c3', 'c3'])
    expect(watched.failure).toBeUndefined()
    await watched.reader.cancel()
  })

  test('a fatal ending is delivered after the buffered items', async () => {
    const { events, stream } = fakeSetup()
    const watch = events.watch({ name: 'ticks' })
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    await first.write(...frames.event('e1', 'c1'))
    await first.write(...frames.terminated(EVENTS_ERROR.NOT_FOUND, 'Event type removed'))
    await until(() => first.request.signal.aborted)
    await settle()
    const reader = watch.getReader()
    await expect(reader.read()).resolves.toMatchObject({
      value: { type: 'event', event: { eventId: 'e1' } },
    })
    await expect(reader.read()).rejects.toBeInstanceOf(EventsWatchError)
  })

  test('NotFound/Forbidden/Unsupported on poll are fatal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    for (const code of [EVENTS_ERROR.NOT_FOUND, EVENTS_ERROR.FORBIDDEN, EVENTS_ERROR.UNSUPPORTED]) {
      const { events, requests } = fakeSetup({
        types: [eventType('ticks', ['poll'])],
        poll: scriptedPoll([new RPCError({ code, message: 'No', data: { why: code } })]),
      })
      const watched = collect(events.watch({ name: 'ticks' }))
      await watched.finished
      expect(watched.failure).toBeInstanceOf(EventsWatchError)
      expect(watched.failure).toMatchObject({ code, message: 'No', data: { why: code } })
      await advance(60_000)
      await settle()
      expect(requests('events/poll')).toHaveLength(1)
    }
  })

  test('other poll errors yield an error item and back off', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { events, requests } = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: scriptedPoll([
        new RPCError({ code: -32603, message: 'Store down' }),
        pollResult(['e1'], 'c1'),
      ]),
    })
    const watched = collect(events.watch({ name: 'ticks' }))
    await until(() => watched.items.length === 1)
    expect(watched.items[0]).toEqual({
      type: 'error',
      error: { code: -32603, message: 'Store down' },
    })
    await advance(499)
    await settle()
    expect(requests('events/poll')).toHaveLength(1)
    await advance(1)
    await until(() => watched.items.length === 2)
    expect(eventIDs(watched.items)).toEqual(['e1'])
    await watched.reader.cancel()
  })
})

describe('watch: dedup', () => {
  test('duplicate eventId within window is dropped', async () => {
    const { events, stream } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    await first.write(...frames.event('e1', 'c1'))
    await first.write(...frames.event('e1', 'c1'))
    await first.write(...frames.event('e2', 'c2'))
    await until(() => watched.items.length === 2)
    await settle()
    expect(eventIDs(watched.items)).toEqual(['e1', 'e2'])
    await watched.reader.cancel()
  })

  test('window is bounded at 1000 ids', async () => {
    const { events, stream } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    for (let i = 0; i <= 1_000; i++) {
      await first.write(...frames.event(`e${i}`, `c${i}`))
    }
    await first.write(...frames.event('e1000', 'c1000'))
    await first.write(...frames.event('e0', 'c1001'))
    await until(() => watched.items.length === 1_002)
    await settle()
    expect(eventIDs(watched.items).slice(-2)).toEqual(['e1000', 'e0'])
    expect(watched.items).toHaveLength(1_002)
    await watched.reader.cancel()
  })
})

describe('watch: cancel', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  test('cancel stops timers and the underlying request', async () => {
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0', 5_000))
    await settle()
    await watched.reader.cancel()
    await until(() => first.request.signal.aborted)
    await advance(3_600_000)
    await settle()
    expect(streams).toHaveLength(1)

    const signals: Array<AbortSignal> = []
    const polled = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: (request) => {
        signals.push(request.signal)
        return new Promise(() => {})
      },
    })
    const watchedPoll = collect(polled.events.watch({ name: 'ticks' }))
    await until(() => signals.length === 1)
    await watchedPoll.reader.cancel()
    await until(() => signals[0]?.aborted === true)
    await advance(3_600_000)
    await settle()
    expect(polled.requests('events/poll')).toHaveLength(1)
  })

  test('aborting the signal closes the watch', async () => {
    const { events, stream } = fakeSetup()
    const controller = new AbortController()
    const watched = collect(events.watch({ name: 'ticks' }, { signal: controller.signal }))
    const first = await stream(0)
    controller.abort()
    await watched.finished
    expect(watched.failure).toBeUndefined()
    await until(() => first.request.signal.aborted)
  })
})
