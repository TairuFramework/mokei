import { EVENTS_ERROR } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { EventsWatchError } from '../src/index.js'
import { EventIDWindow } from '../src/watch.js'
import {
  advance,
  collect,
  disposeAll,
  eventIDs,
  eventType,
  fakeSetup,
  frames,
  sentCursors,
  settle,
  until,
} from './support.js'

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await disposeAll()
})

describe('watch against a hostile server', () => {
  test('malformed frame is ignored with a recoverable error item', async () => {
    const { events, stream } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    // Stamped with the stream's subscription id, but not an Events frame.
    await first.write('notifications/tools/list_changed', {})
    await first.write(...frames.event('e1', 'c1'))
    await until(() => watched.items.length === 2)
    expect(watched.items[0]).toEqual({
      type: 'error',
      error: {
        code: -32603,
        message: 'Malformed events stream frame',
        data: { method: 'notifications/tools/list_changed' },
      },
    })
    expect(eventIDs(watched.items)).toEqual(['e1'])
    await watched.reader.cancel()
  })

  test('stream without active first is treated as dead and reconnects', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { events, stream, sent } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks', cursor: 'c0' }))
    const first = await stream(0)
    await first.write(...frames.event('e1', 'c1'))
    await settle()
    // Fires the timers that handling the reopened request schedules.
    await advance(1)
    await stream(1)
    expect(first.request.signal.aborted).toBe(true)
    expect(sentCursors(sent, 'events/stream')).toEqual(['c0', 'c0'])
    expect(watched.items).toEqual([])

    // A stream that never sends anything is dead once the pre-`active` deadline (90 s) passes.
    await advance(89_999)
    await settle()
    expect(sentCursors(sent, 'events/stream')).toHaveLength(2)
    await advance(1)
    await settle()
    // Fires the timers that handling the reopened request schedules.
    await advance(1)
    await stream(2)
    await watched.reader.cancel()
  })

  test('non-Events frames do not keep a stream alive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    // Dead after 3 x 1000 ms without an Events frame.
    await first.write(...frames.active('c0', 1_000))
    await settle()
    for (let index = 0; index < 5; index++) {
      await advance(500)
      // Stamped with the stream's subscription id, but not an Events frame.
      await first.write('notifications/tools/list_changed', {})
      await settle()
    }
    // 2500 ms since `active`: still alive.
    expect(streams).toHaveLength(1)
    await advance(500)
    await settle()
    // Fires the timers that handling the reopened request schedules.
    await advance(1)
    await stream(1)
    expect(first.request.signal.aborted).toBe(true)
    await watched.reader.cancel()
  })

  test('Events frames keep a stream alive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0', 1_000))
    await settle()
    for (let index = 0; index < 8; index++) {
      await advance(2_000)
      await first.write(...frames.heartbeat('c0'))
      await settle()
    }
    expect(streams).toHaveLength(1)
    await watched.reader.cancel()
  })

  test('a closed client ends the watch while listing types instead of retrying', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { client, events, pair, requests } = fakeSetup()
    await client.discover()
    await pair.dispose()
    await until(() => client.closedSignal.aborted)
    const reader = events.watch({ name: 'ticks' }).getReader()
    const outcome = await Promise.race([
      (async () => {
        for (;;) {
          const next = await reader.read()
          if (next.done) return 'done'
        }
      })().catch((error: unknown) => error),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
    ])
    expect(outcome).toBeInstanceOf(EventsWatchError)
    expect((outcome as EventsWatchError).message).toMatch(/closed/)
    expect(requests('events/list').length).toBeLessThanOrEqual(1)
    await reader.cancel().catch(() => {})
  })

  test('a closed client ends a streaming watch instead of reconnecting', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { client, events, pair, requests, stream } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    await first.write(...frames.event('e1', 'c1'))
    await until(() => watched.items.length === 1)
    await pair.dispose()
    await until(() => client.closedSignal.aborted)
    await Promise.race([watched.finished, new Promise((resolve) => setTimeout(resolve, 2_000))])
    expect(watched.done).toBe(true)
    expect(watched.failure).toBeInstanceOf(EventsWatchError)
    expect((watched.failure as EventsWatchError).message).toMatch(/closed/)
    // The event read before the close is still delivered, and nothing reopened the stream.
    expect(eventIDs(watched.items)).toEqual(['e1'])
    expect(requests('events/stream')).toHaveLength(1)
  })

  test('an external abort removes the closed-client listener', async () => {
    const { client, events, stream } = fakeSetup()
    const added = vi.spyOn(client.closedSignal, 'addEventListener')
    const removed = vi.spyOn(client.closedSignal, 'removeEventListener')
    const controller = new AbortController()
    const watched = collect(events.watch({ name: 'ticks' }, { signal: controller.signal }))
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    const listener = added.mock.calls.find(([type]) => type === 'abort')?.[1]
    expect(listener).toBeDefined()
    controller.abort()
    await watched.finished
    expect(removed).toHaveBeenCalledWith('abort', listener)
  })

  test('a closed client ends a polling watch instead of retrying', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { client, events, pair, requests } = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: () => ({ events: [], cursor: 'c0', hasMore: false, nextPollMs: 60_000 }),
    })
    const watched = collect(events.watch({ name: 'ticks' }))
    await until(() => requests('events/poll').length === 1)
    await pair.dispose()
    await until(() => client.closedSignal.aborted)
    await Promise.race([watched.finished, new Promise((resolve) => setTimeout(resolve, 2_000))])
    expect(watched.done).toBe(true)
    expect(watched.failure).toBeInstanceOf(EventsWatchError)
    expect((watched.failure as EventsWatchError).message).toMatch(/closed/)
    expect(requests('events/poll')).toHaveLength(1)
  })

  test('oversized eventId set never grows past window', () => {
    const window = new EventIDWindow(1_000)
    for (let i = 0; i < 5_000; i++) {
      expect(window.add(`e${i}`)).toBe(true)
      expect(window.size).toBeLessThanOrEqual(1_000)
    }
    expect(window.add('e4999')).toBe(false)
    expect(window.add('e0')).toBe(true)
  })

  test('a zero or huge heartbeatMs never makes an instant-dead loop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const { events, stream, streams } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    // Clamped to 1000 ms: dead after 3000 ms of silence.
    await first.write(...frames.active('c0', 0))
    await settle()
    await advance(2_999)
    await settle()
    expect(streams).toHaveLength(1)
    await advance(1)
    await settle()
    // Fires the timers that handling the reopened request schedules.
    await advance(1)
    const second = await stream(1)
    // Beyond the timer range: capped, never run after 1 ms as an overflowed timer would be.
    await second.write(...frames.active('c0', 1e300))
    await settle()
    await advance(1_000_000)
    await settle()
    expect(streams).toHaveLength(2)
    await watched.reader.cancel()
  })

  test('a huge nextPollMs is capped to the timer range', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let polls = 0
    const { events } = fakeSetup({
      types: [eventType('ticks', ['poll'])],
      poll: () => {
        polls++
        return { events: [], cursor: 'c', truncated: false, hasMore: false, nextPollMs: 1e300 }
      },
    })
    const watched = collect(events.watch({ name: 'ticks' }))
    await until(() => polls === 1)
    await advance(1_000_000)
    await settle()
    expect(polls).toBe(1)
    await watched.reader.cancel()
  })

  test('an events/stream error response with Forbidden is fatal', async () => {
    const { events, streams, requests } = fakeSetup({
      stream: () => {
        throw new RPCError({ code: EVENTS_ERROR.FORBIDDEN, message: 'Denied' })
      },
    })
    const watched = collect(events.watch({ name: 'ticks' }))
    await watched.finished
    expect(watched.failure).toBeInstanceOf(EventsWatchError)
    expect(watched.failure).toMatchObject({ code: EVENTS_ERROR.FORBIDDEN })
    expect(streams).toHaveLength(0)
    expect(requests('events/stream')).toHaveLength(1)
  })

  test('a slow consumer pauses the stream and resumes from the last delivered cursor', async () => {
    const { events, stream, sent } = fakeSetup()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const watch = events.watch({ name: 'ticks' })
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    // Nobody reads: the watch buffers up to 1000 items, then cancels the stream.
    let written = 0
    try {
      for (; written < 1_100; written++) {
        await first.write(...frames.event(`e${written}`, `c${written}`))
      }
    } catch {
      // The watch cancelled the request.
    }
    await until(() => first.request.signal.aborted)
    await settle()
    expect(sentCursors(sent, 'events/stream')).toEqual([null])

    // Draining to the low watermark (500 buffered) resumes from the cursor of the last buffered
    // item, with no backoff.
    const reader = watch.getReader()
    const read: Array<string> = []
    const readEvent = async () => {
      const next = await reader.read()
      if (next.value?.type === 'event') read.push(next.value.event.eventId)
    }
    for (let i = 0; i < 499; i++) await readEvent()
    await settle()
    expect(sentCursors(sent, 'events/stream')).toEqual([null])
    for (let i = 499; i < 1_000; i++) {
      await readEvent()
    }
    expect(read[0]).toBe('e0')
    expect(read.at(-1)).toBe('e999')
    const second = await stream(1)
    expect(sentCursors(sent, 'events/stream')).toEqual([null, 'c999'])
    await second.write(...frames.active('c999'))
    await second.write(...frames.event('e1000', 'c1000'))
    const next = await reader.read()
    expect(next.value).toMatchObject({ type: 'event', event: { eventId: 'e1000' } })
    await reader.cancel()
  })
  test('a consumer slower than the server backlog reopens once per half buffer', async () => {
    const { events, stream, sent } = fakeSetup()
    const Backlog = 5_000
    // Every stream replays the whole backlog after its cursor at once, until cancelled.
    void (async () => {
      for (let index = 0; ; index++) {
        const opened = await stream(index)
        const cursor = opened.request.params.cursor as string | null
        void (async () => {
          try {
            await opened.write(...frames.active(cursor))
            for (let n = cursor == null ? 0 : Number(cursor.slice(1)) + 1; n < Backlog; n++) {
              await opened.write(...frames.event(`e${n}`, `c${n}`))
            }
          } catch {
            // Cancelled by the watch.
          }
        })()
      }
    })()
    const reader = events.watch({ name: 'ticks' }).getReader()
    const read: Array<string> = []
    while (read.length < 3_000) {
      const next = await reader.read()
      if (next.value?.type === 'event') read.push(next.value.event.eventId)
      // A slow consumer: lets the stream run ahead between reads.
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(read).toEqual(Array.from({ length: 3_000 }, (_, n) => `e${n}`))
    // One open, then one reopen per 500 items read past the first full buffer.
    expect(sentCursors(sent, 'events/stream').length).toBeLessThanOrEqual(6)
    await reader.cancel()
  })

  test('a stream lost on an open client reopens with backoff and keeps the watch open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const { events, stream, sent } = fakeSetup()
    const watched = collect(events.watch({ name: 'ticks' }))
    const first = await stream(0)
    await first.write(...frames.active('c0'))
    await first.write(...frames.heartbeat('c1'))
    await settle()
    // The stream ends (its terminal result, no `terminated` frame) while the client stays
    // connected: a closed client ends the watch instead, see above.
    await first.writer.close()
    await settle()
    // Each reopen ends at once too; attempts are paced 500, 1000, 2000 ms.
    for (const [index, delay] of [500, 1_000, 2_000].entries()) {
      await advance(delay - 1)
      await settle()
      expect(sentCursors(sent, 'events/stream')).toHaveLength(index + 1)
      await advance(1)
      await settle()
      expect(sentCursors(sent, 'events/stream')).toHaveLength(index + 2)
      const reopened = await stream(index + 1)
      await reopened.writer.close()
      await settle()
    }
    expect(sentCursors(sent, 'events/stream').at(-1)).toBe('c1')
    expect(watched.items).toEqual([])
    expect(watched.done).toBe(false)
    await watched.reader.cancel()
  })
})
