import { DirectTransports } from '@enkaku/transport'
import type { ClientMessage, ServerMessage, ServerNotification } from '@mokei/context-protocol'
import {
  EVENTS,
  EVENTS_ERROR,
  EVENTS_HEARTBEAT_METHOD,
  EVENTS_LIST_CHANGED_METHOD,
  EVENTS_STREAM_METHOD,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import {
  ContextServer,
  type ExtensionHandlerRequest,
  type ServerExtension,
} from '@mokei/context-server'
import { defer } from '@sozai/async'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { ContextClient, onListenNotification, openStream } from '../src/index.js'

const STREAM_PARAMS = { name: 'ticks', arguments: {}, cursor: null }

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function heartbeat(cursor: string): ServerNotification {
  return {
    jsonrpc: '2.0',
    method: EVENTS_HEARTBEAT_METHOD,
    params: { cursor },
  } as unknown as ServerNotification
}

type ExtensionHub = Parameters<NonNullable<ServerExtension['attachHub']>>[0]

type Handler = (request: ExtensionHandlerRequest) => unknown

type SetupOptions = {
  handler?: Handler
  requestTimeout?: number
  resources?: boolean
}

/** A real `2026-07-28` server serving `events/stream` through a test Events extension. */
function setup(options: SetupOptions = {}) {
  const pair = new DirectTransports<ServerMessage, ClientMessage>()
  cleanup.push(() => pair.dispose())
  const sent: Array<ClientMessage> = []
  const clientWrite = pair.client.write.bind(pair.client)
  pair.client.write = ((message: ClientMessage) => {
    sent.push(message)
    return clientWrite(message)
  }) as typeof pair.client.write
  const hub = defer<ExtensionHub>()
  const extension: ServerExtension = {
    definition: EVENTS,
    handlers: options.handler == null ? {} : { [EVENTS_STREAM_METHOD]: options.handler },
    streaming: [EVENTS_STREAM_METHOD],
    uncached: [EVENTS_STREAM_METHOD],
    attachHub: (attached) => {
      hub.resolve(attached)
      return () => {}
    },
  }
  const server = new ContextServer({
    name: 'extension-stream-test',
    version: '1.0.0',
    protocolVersions: ['2026-07-28'],
    transport: pair.server,
    subscriptions: true,
    resources:
      options.resources === true
        ? { list: () => ({ resources: [] }), read: () => ({ contents: [] }) }
        : undefined,
    extensions: [extension],
  })
  cleanup.push(() => server.dispose())
  const client = new ContextClient({
    protocolVersion: '2026-07-28',
    transport: pair.client,
    extensions: [EVENTS],
    requestTimeout: options.requestTimeout,
  })
  cleanup.push(() => client.dispose())
  const listens = () =>
    sent
      .filter((message) => (message as { method?: string }).method === 'subscriptions/listen')
      .map(
        (message) =>
          (message as { params: { notifications: Record<string, unknown> } }).params.notifications,
      )
  return { client, server, sent, hub: hub.promise, listens }
}

/** A handler that opens a stream and hands it, with its request, to the test. */
function streamingHandler(result?: Record<string, unknown>) {
  const opened = defer<{ writer: WritableStreamDefaultWriter; request: ExtensionHandlerRequest }>()
  const handler: Handler = (request) => {
    const stream = request.stream({ result: result ?? { resultType: 'complete' } })
    opened.resolve({ writer: stream.writable.getWriter(), request })
    return stream.response
  }
  return { handler, opened: opened.promise }
}

async function readAll(stream: ReadableStream<ServerNotification>) {
  const reader = stream.getReader()
  const values: Array<ServerNotification> = []
  for (;;) {
    const next = await reader.read()
    if (next.done) return values
    values.push(next.value)
  }
}

const cursors = (values: Array<ServerNotification>) =>
  values.map((value) => (value.params as { cursor?: string }).cursor)

describe('openStream', () => {
  test('openStream yields routed notifications then resolves result', async () => {
    const { handler, opened } = streamingHandler()
    const { client } = setup({ handler })
    const { notifications, result } = openStream<{ resultType: string }>(
      client,
      EVENTS_STREAM_METHOD,
      STREAM_PARAMS,
    )
    const collected = readAll(notifications)
    const { writer } = await opened
    await writer.write(heartbeat('a'))
    await writer.write(heartbeat('b'))
    await writer.close()
    expect(cursors(await collected)).toEqual(['a', 'b'])
    await expect(result).resolves.toMatchObject({ resultType: 'complete' })
  })

  test('two concurrent streams do not cross notifications', async () => {
    const opened: Array<{ writer: WritableStreamDefaultWriter; name: string }> = []
    const both = defer<void>()
    const handler: Handler = (request) => {
      const stream = request.stream({ result: { resultType: 'complete' } })
      opened.push({ writer: stream.writable.getWriter(), name: String(request.params.name) })
      if (opened.length === 2) both.resolve()
      return stream.response
    }
    const { client } = setup({ handler })
    const one = openStream(client, EVENTS_STREAM_METHOD, { ...STREAM_PARAMS, name: 'one' })
    const two = openStream(client, EVENTS_STREAM_METHOD, { ...STREAM_PARAMS, name: 'two' })
    const collectedOne = readAll(one.notifications)
    const collectedTwo = readAll(two.notifications)
    await both.promise
    const writer = (name: string) => opened.find((entry) => entry.name === name)?.writer
    await writer('two')?.write(heartbeat('two-1'))
    await writer('one')?.write(heartbeat('one-1'))
    await writer('two')?.write(heartbeat('two-2'))
    await writer('one')?.close()
    await writer('two')?.close()
    expect(cursors(await collectedOne)).toEqual(['one-1'])
    expect(cursors(await collectedTwo)).toEqual(['two-1', 'two-2'])
    await Promise.all([one.result, two.result])
  })

  test('cancel sends notifications/cancelled and the server signal aborts', async () => {
    const { handler, opened } = streamingHandler()
    const { client, sent } = setup({ handler })
    const { notifications, result } = openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS)
    const reader = notifications.getReader()
    const { writer, request } = await opened
    await writer.write(heartbeat('a'))
    expect((await reader.read()).value).toMatchObject({ params: { cursor: 'a' } })
    const aborted = defer<void>()
    request.signal.addEventListener('abort', () => aborted.resolve())
    await reader.cancel()
    await aborted.promise
    expect(request.signal.aborted).toBe(true)
    const streamID = (
      sent.find((m) => (m as { method?: string }).method === EVENTS_STREAM_METHOD) as {
        id: number
      }
    ).id
    expect(sent).toContainEqual(
      expect.objectContaining({
        method: 'notifications/cancelled',
        params: expect.objectContaining({ requestId: streamID }),
      }),
    )
    await expect(result).rejects.toThrow()
  })

  test('aborting the signal cancels the request', async () => {
    const { handler, opened } = streamingHandler()
    const { client } = setup({ handler })
    const controller = new AbortController()
    const { notifications, result } = openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS, {
      signal: controller.signal,
    })
    const { request } = await opened
    const aborted = defer<void>()
    request.signal.addEventListener('abort', () => aborted.resolve())
    controller.abort()
    await aborted.promise
    await expect(result).rejects.toThrow()
    expect(await readAll(notifications)).toEqual([])
  })

  test('error response rejects result and errors notifications', async () => {
    const { client } = setup({
      handler: () => {
        throw new RPCError({ code: -32023, message: 'No such event' })
      },
    })
    const { notifications, result } = openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS)
    await expect(result).rejects.toMatchObject({ code: -32023 })
    await expect(notifications.getReader().read()).rejects.toMatchObject({ code: -32023 })
  })

  test('overflowing maxBufferedNotifications errors notifications and cancels', async () => {
    const { handler, opened } = streamingHandler()
    const { client, sent } = setup({ handler })
    const { notifications, result } = openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS, {
      maxBufferedNotifications: 3,
    })
    const { writer, request } = await opened
    const aborted = defer<void>()
    request.signal.addEventListener('abort', () => aborted.resolve())
    for (const cursor of ['a', 'b', 'c', 'd']) {
      await writer.write(heartbeat(cursor))
    }
    await aborted.promise
    const reader = notifications.getReader()
    await expect(reader.read()).rejects.toMatchObject({
      code: EVENTS_ERROR.RESOURCE_EXHAUSTED,
    })
    expect(sent).toContainEqual(expect.objectContaining({ method: 'notifications/cancelled' }))
    await expect(result).rejects.toThrow()
  })

  test('a consumer reading as it goes never overflows', async () => {
    const { handler, opened } = streamingHandler()
    const { client } = setup({ handler })
    const { notifications, result } = openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS, {
      maxBufferedNotifications: 1,
    })
    const reader = notifications.getReader()
    const { writer } = await opened
    for (const cursor of ['a', 'b', 'c']) {
      await writer.write(heartbeat(cursor))
      expect((await reader.read()).value).toMatchObject({ params: { cursor } })
    }
    await writer.close()
    expect((await reader.read()).done).toBe(true)
    await expect(result).resolves.toMatchObject({ resultType: 'complete' })
  })

  test('an abort before setup completes ends the stream without sending it', async () => {
    // No server answers, so setup's `server/discover` never completes.
    const pair = new DirectTransports<ServerMessage, ClientMessage>()
    cleanup.push(() => pair.dispose())
    const sent: Array<ClientMessage> = []
    const clientWrite = pair.client.write.bind(pair.client)
    pair.client.write = ((message: ClientMessage) => {
      sent.push(message)
      return clientWrite(message)
    }) as typeof pair.client.write
    const client = new ContextClient({
      protocolVersion: '2026-07-28',
      transport: pair.client,
      extensions: [EVENTS],
    })
    cleanup.push(() => client.dispose())
    const controller = new AbortController()
    const { notifications, result } = openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS, {
      signal: controller.signal,
    })
    const reason = new Error('stop')
    controller.abort(reason)
    const settled = await Promise.race([
      result.then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 200)),
    ])
    expect(settled).toBe(reason)
    expect(await readAll(notifications)).toEqual([])
    expect(sent.some((m) => (m as { method?: string }).method === EVENTS_STREAM_METHOD)).toBe(false)
  })

  test('a close without a terminal closes notifications and rejects result', async () => {
    const { handler, opened } = streamingHandler()
    const { client, server } = setup({ handler })
    const { notifications, result } = openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS)
    const reader = notifications.getReader()
    const { writer } = await opened
    await writer.write(heartbeat('a'))
    expect((await reader.read()).value).toMatchObject({ params: { cursor: 'a' } })
    // An abrupt end after a frame writes no terminal; closing the wire ends the exchange.
    await writer.abort(new Error('gone'))
    await server.dispose()
    expect((await reader.read()).done).toBe(true)
    await expect(result).rejects.toThrow()
  })

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'maxBufferedNotifications %s throws TypeError',
    (maxBufferedNotifications) => {
      const { client, sent } = setup()
      expect(() =>
        openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS, { maxBufferedNotifications }),
      ).toThrow(TypeError)
      expect(sent.some((m) => (m as { method?: string }).method === EVENTS_STREAM_METHOD)).toBe(
        false,
      )
    },
  )

  test('a stream outlives the default request timeout', async () => {
    const { handler, opened } = streamingHandler()
    const { client } = setup({ handler, requestTimeout: 50 })
    // Warm discovery so the gate's own `server/discover` is not what the timeout races.
    await client.discover()
    const { notifications, result } = openStream(client, EVENTS_STREAM_METHOD, STREAM_PARAMS)
    const collected = readAll(notifications)
    const { writer } = await opened
    await new Promise((resolve) => setTimeout(resolve, 150))
    await writer.write(heartbeat('late'))
    await writer.close()
    expect(cursors(await collected)).toEqual(['late'])
    await expect(result).resolves.toMatchObject({ resultType: 'complete' })
  })
})

describe('onListenNotification', () => {
  test('onListenNotification adds the filter key and receives the notification', async () => {
    const { client, hub, listens } = setup()
    await client.discover()
    const listener = vi.fn()
    onListenNotification(client, {
      filterKey: 'eventsListChanged',
      method: EVENTS_LIST_CHANGED_METHOD,
      enabled: () => true,
      listener,
    })
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).toMatchObject({ eventsListChanged: true })
    })
    expect(listens().at(-1)).toMatchObject({ eventsListChanged: true })
    await (await hub).notify('eventsListChanged', {
      jsonrpc: '2.0',
      method: EVENTS_LIST_CHANGED_METHOD,
      params: {},
    } as unknown as ServerNotification)
    await vi.waitFor(() => {
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ method: EVENTS_LIST_CHANGED_METHOD }),
      )
    })
  })

  test('onListenNotification unsubscribe removes the key on the next listen', async () => {
    const { client, listens } = setup({ resources: true })
    await client.discover()
    const listener = vi.fn()
    const unsubscribe = onListenNotification(client, {
      filterKey: 'eventsListChanged',
      method: EVENTS_LIST_CHANGED_METHOD,
      enabled: () => true,
      listener,
    })
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).toMatchObject({ eventsListChanged: true })
    })
    unsubscribe()
    await client.subscribeResource({ uri: 'test://a' })
    const last = listens().at(-1)
    expect(last).toMatchObject({ resourceSubscriptions: ['test://a'] })
    expect(last).not.toHaveProperty('eventsListChanged')
  })

  test('a contribution registered before setup joins the auto-opened listen', async () => {
    const { client, listens } = setup()
    onListenNotification(client, {
      filterKey: 'eventsListChanged',
      method: EVENTS_LIST_CHANGED_METHOD,
      enabled: () => true,
      listener: () => {},
    })
    await client.discover()
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).toMatchObject({ eventsListChanged: true })
    })
    expect(listens()).toHaveLength(1)
    expect(listens()[0]).toMatchObject({ eventsListChanged: true })
  })

  test('an unsubscribed listener receives nothing more', async () => {
    const { client, hub } = setup()
    await client.discover()
    const removed = vi.fn()
    const kept = vi.fn()
    const unsubscribe = onListenNotification(client, {
      filterKey: 'eventsListChanged',
      method: EVENTS_LIST_CHANGED_METHOD,
      enabled: () => true,
      listener: removed,
    })
    onListenNotification(client, {
      filterKey: 'eventsListChanged',
      method: EVENTS_LIST_CHANGED_METHOD,
      enabled: () => true,
      listener: kept,
    })
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).toMatchObject({ eventsListChanged: true })
    })
    unsubscribe()
    await (await hub).notify('eventsListChanged', {
      jsonrpc: '2.0',
      method: EVENTS_LIST_CHANGED_METHOD,
      params: {},
    } as unknown as ServerNotification)
    // Delivered to the listener still registered, so the notification did arrive.
    await vi.waitFor(() => {
      expect(kept).toHaveBeenCalledOnce()
    })
    expect(removed).not.toHaveBeenCalled()
  })

  test('no contributions leaves the auto-open filter unchanged', async () => {
    const { client, listens } = setup({ resources: true })
    await client.discover()
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).not.toBeNull()
    })
    expect(listens()).toEqual([{ resourcesListChanged: true, resourceSubscriptions: [] }])
  })

  test('a disabled contribution adds no key', async () => {
    const { client, listens } = setup({ resources: true })
    onListenNotification(client, {
      filterKey: 'eventsListChanged',
      method: EVENTS_LIST_CHANGED_METHOD,
      enabled: () => false,
      listener: () => {},
    })
    await client.discover()
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).not.toBeNull()
    })
    expect(listens()).toEqual([{ resourcesListChanged: true, resourceSubscriptions: [] }])
  })
})

describe('closedSignal', () => {
  test('aborts when the client is disposed', async () => {
    const { client } = setup()
    await client.discover()
    expect(client.closedSignal.aborted).toBe(false)
    await client.dispose()
    expect(client.closedSignal.aborted).toBe(true)
  })

  test('aborts when the server ends the connection', async () => {
    const { client, server } = setup()
    await client.discover()
    await server.dispose()
    await vi.waitFor(() => {
      expect(client.closedSignal.aborted).toBe(true)
    })
  })
})
