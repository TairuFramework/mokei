import { EVENTS_EVENT_METHOD, EVENTS_HEARTBEAT_METHOD } from '@mokei/context-protocol'
import { afterEach, describe, expect, test, vi } from 'vitest'

import type { EventStreamFrame } from '../src/index.js'
import { disposeAll, eventType, fakeSetup, frames, ORDER, realSetup } from './support.js'

afterEach(disposeAll)

async function readFrames(stream: ReadableStream<EventStreamFrame>, count: number) {
  const reader = stream.getReader()
  const values: Array<EventStreamFrame> = []
  while (values.length < count) {
    const next = await reader.read()
    if (next.done) break
    values.push(next.value)
  }
  reader.releaseLock()
  return values
}

describe('createEventsClient', () => {
  test('listAllEvents pages', async () => {
    const pages: Record<string, unknown> = {
      start: { events: [eventType('a')], nextCursor: 'p2' },
      p2: { events: [eventType('b')], nextCursor: 'p3' },
      p3: { events: [eventType('c')] },
    }
    const { events, requests } = fakeSetup({
      list: (request) => pages[(request.params.cursor as string | undefined) ?? 'start'],
    })
    const all = await events.listAllEvents()
    expect(all.map((type) => type.name)).toEqual(['a', 'b', 'c'])
    expect(requests('events/list')).toHaveLength(3)
    const page = await events.listEvents({ cursor: 'p2' })
    expect(page.events.map((type) => type.name)).toEqual(['b'])
    expect(page.nextCursor).toBe('p3')
  })

  test('listAllEvents against the real server', async () => {
    const { events } = realSetup()
    const all = await events.listAllEvents()
    expect(all).toEqual([expect.objectContaining({ name: ORDER.name, delivery: ['poll', 'push'] })])
  })

  test('poll validates result shape', async () => {
    const { events } = fakeSetup({ poll: () => ({ events: [] }) })
    await expect(events.poll({ name: 'ticks', arguments: {}, cursor: null })).rejects.toMatchObject(
      { code: -32603, message: 'Invalid events/poll result' },
    )
  })

  test('poll returns the server result', async () => {
    const { events, catalog } = realSetup()
    await catalog.emit(ORDER.name, { orderId: 'o-0' })
    const first = await events.poll({ name: ORDER.name, arguments: {}, cursor: null })
    expect(first).toMatchObject({ events: [], truncated: false, hasMore: false })
    await catalog.emit(ORDER.name, { orderId: 'o-1' })
    const next = await events.poll({ name: ORDER.name, arguments: {}, cursor: first.cursor })
    expect(next.events).toEqual([expect.objectContaining({ data: { orderId: 'o-1' } })])
  })

  test('stream yields typed frames', async () => {
    const { events, stream } = fakeSetup()
    const { frames: output, result } = events.stream({ name: 'ticks', arguments: {}, cursor: null })
    const fake = await stream(0)
    await fake.write(...frames.active('c0'))
    await fake.write('notifications/tools/list_changed', {})
    await fake.write(...frames.event('e1', 'c1', { n: 1 }))
    await fake.write(...frames.heartbeat('c1'))
    await fake.writer.close()
    const values = await readFrames(output, 4)
    expect(values.map((frame) => frame.method)).toEqual([
      'notifications/events/active',
      EVENTS_EVENT_METHOD,
      EVENTS_HEARTBEAT_METHOD,
    ])
    expect(values[1]?.params).toMatchObject({ eventId: 'e1', cursor: 'c1', data: { n: 1 } })
    await expect(result).resolves.toMatchObject({ resultType: 'complete' })
  })

  test('an onListChanged listener that rejects is reported through onError', async () => {
    const failure = new Error('listener failed')
    const errors: Array<Error> = []
    const unhandled: Array<unknown> = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    const { events, catalog, client } = realSetup({ onError: (error) => errors.push(error) })
    let calls = 0
    process.on('unhandledRejection', onUnhandled)
    try {
      await client.discover()
      events.onListChanged(async () => {
        calls += 1
        throw failure
      })
      await vi.waitFor(() => {
        expect(client.subscriptionFilter).toMatchObject({ eventsListChanged: true })
      })
      catalog.define({ ...ORDER, name: 'order.shipped' })
      await vi.waitFor(() => expect(calls).toBe(1))
      await new Promise<void>((resolve) => setImmediate(resolve))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(unhandled).toEqual([])
    expect(errors).toEqual([failure])
  })

  test('onListChanged fires on notifications/events/list_changed', async () => {
    const { events, catalog, client } = realSetup()
    await client.discover()
    const listener = vi.fn()
    const unsubscribe = events.onListChanged(listener)
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).toMatchObject({ eventsListChanged: true })
    })
    catalog.define({ ...ORDER, name: 'order.shipped' })
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))

    await client.subscribeResource({ uri: 'test://a' })
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).toMatchObject({
        eventsListChanged: true,
        resourceSubscriptions: ['test://a'],
      })
    })
    catalog.remove('order.shipped')
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2))

    unsubscribe()
    await client.unsubscribeResource({ uri: 'test://a' })
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).not.toHaveProperty('eventsListChanged')
    })
    catalog.define({ ...ORDER, name: 'order.cancelled' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(listener).toHaveBeenCalledTimes(2)
  })
})
