import {
  EVENTS,
  INTERNAL_ERROR,
  META_SUBSCRIPTION_ID,
  type ServerNotification,
} from '@mokei/context-protocol'
import {
  ContextServer,
  createSubscriptionHub,
  type ExtensionStream,
  type ServerEvents,
  type ServerExtension,
  type SubscriptionHub,
} from '@mokei/context-server'
import { EventEmitter } from '@sozai/event'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createHTTPHandler, type HTTPHandler, type HTTPHandlerParams } from '../src/handler.js'
import { mcpHeaders } from './mcp-headers.js'

/** The real `EVENTS` registry entry: `events/stream` is the streaming method under test. */
const STREAM_METHOD = 'events/stream'

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
}

type Opened = { stream: ExtensionStream; signal: AbortSignal }

type StreamContext = { handler: HTTPHandler; nextOpened: () => Promise<Opened> }

/**
 * A test Events extension whose `events/stream` handler opens a stream and hands it to the test,
 * with an `attachHub` spy so hub attachment can be observed.
 */
function createExtension(overrides: Partial<ServerExtension> = {}) {
  const opened: Array<Opened> = []
  const waiters: Array<(value: Opened) => void> = []
  const detach = vi.fn()
  const attachHub = vi.fn(() => detach)
  const extension: ServerExtension = {
    definition: EVENTS,
    streaming: [STREAM_METHOD],
    handlers: {
      [STREAM_METHOD]: (request) => {
        const stream = request.stream({ result: { resultType: 'complete' } })
        const entry = { stream, signal: request.signal }
        const waiter = waiters.shift()
        if (waiter == null) opened.push(entry)
        else waiter(entry)
        return stream.response
      },
    },
    attachHub,
    ...overrides,
  }
  function nextOpened(): Promise<Opened> {
    const entry = opened.shift()
    if (entry != null) return Promise.resolve(entry)
    return new Promise((resolve) => waiters.push(resolve))
  }
  return { extension, nextOpened, attachHub, detach }
}

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function setup(
  options: {
    hub?: boolean
    overrides?: Partial<HTTPHandlerParams>
    extension?: Partial<ServerExtension>
  } = {},
) {
  const ext = createExtension(options.extension)
  const hub: SubscriptionHub | undefined =
    options.hub === false
      ? undefined
      : createSubscriptionHub({
          events: new EventEmitter<ServerEvents>(),
          extensions: [ext.extension],
        })
  const servers: Array<ContextServer> = []
  const handler: HTTPHandler = createHTTPHandler({
    subscriptionHub: hub,
    // Short, so a stream outliving it shows it runs without the stateless response deadline.
    statelessTimeoutMs: 50,
    createServer: ({ transport, subscriptionHub, connectionID }) => {
      const server = new ContextServer({
        name: 'extension-stream-test',
        version: '1.0.0',
        protocolVersions: ['2026-07-28', '2025-11-25'],
        transport,
        subscriptionHub,
        connectionID,
        extensions: [ext.extension],
      })
      servers.push(server)
      return server
    },
    ...options.overrides,
  })
  cleanup.push(async () => {
    await handler.dispose()
    await hub?.dispose()
  })
  return { ...ext, hub, handler, servers }
}

const STREAM_PARAMS = { name: 'tick', arguments: {}, cursor: null }

function initializeRequest(): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    }),
  })
}

function streamRequest(
  id: string | number,
  options: { signal?: AbortSignal; headers?: Record<string, string> } = {},
): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      ...mcpHeaders(STREAM_METHOD, STREAM_PARAMS),
      ...options.headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: STREAM_METHOD,
      params: { ...STREAM_PARAMS, _meta: META },
    }),
    signal: options.signal,
  })
}

function listenRequest(id: string | number, filter: Record<string, unknown> = {}): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      ...mcpHeaders('subscriptions/listen'),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'subscriptions/listen',
      params: { notifications: filter, _meta: META },
    }),
  })
}

function frame(n: number): ServerNotification {
  return {
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: { level: 'info', data: n },
  } as ServerNotification
}

/** Reads the `data:` payloads of an SSE body one message at a time, skipping the priming event. */
function createReader(response: Response) {
  const body = response.body
  if (body == null) throw new Error('Response has no readable body')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  // biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary message shapes
  async function next(): Promise<any | undefined> {
    for (;;) {
      const separator = buffer.indexOf('\n\n')
      if (separator !== -1) {
        const block = buffer.slice(0, separator)
        buffer = buffer.slice(separator + 2)
        const data = block
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice(6)
        if (data == null || data.trim() === '') continue
        return JSON.parse(data)
      }
      const { value, done } = await reader.read()
      if (done) return undefined
      buffer += decoder.decode(value, { stream: true })
    }
  }
  return { next, cancel: () => reader.cancel() }
}

/** Yields to the event loop so pending writes and registrations run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10))

/** Resolves `'timeout'` when `promise` does not settle within `ms`. */
function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return Promise.race([
    promise,
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms)),
  ])
}

/**
 * Starts a stream POST and waits for its handler to open the stream. The response settles on the
 * exchange's first write, so callers write (or end) before awaiting `response`.
 */
async function openStream(
  context: StreamContext,
  id: string | number,
  options?: { signal?: AbortSignal },
) {
  const response = context.handler.handleRequest(streamRequest(id, options))
  const opened = await context.nextOpened()
  return { response, opened, writer: opened.stream.writable.getWriter() }
}

const LIST_CHANGED = {
  jsonrpc: '2.0',
  method: 'notifications/events/list_changed',
  params: {},
} as unknown as ServerNotification

describe('stateless streaming extension methods', () => {
  test('stateless streaming method holds the SSE response open and streams frames', async () => {
    const context = setup()
    const { response, writer } = await openStream(context, 1)
    void writer.write(frame(1))
    void writer.write(frame(2))
    const opened = await response
    expect(opened.status).toBe(200)
    expect(opened.headers.get('Content-Type')).toContain('text/event-stream')
    const reader = createReader(opened)
    for (const n of [1, 2]) {
      const message = await reader.next()
      expect(message.method).toBe('notifications/message')
      expect(message.params.data).toBe(n)
      expect(message.params._meta[META_SUBSCRIPTION_ID]).toBe(1)
    }
    // Held open, past the stateless response timeout: nothing else arrives until the handler
    // ends the stream.
    expect(await raceTimeout(reader.next(), 100)).toBe('timeout')
    await reader.cancel()
  })

  test('handler close() ends the SSE response with the terminal', async () => {
    const context = setup({ overrides: { maxSubscriptionExchanges: 1 } })
    const { response, writer } = await openStream(context, 1)
    void writer.write(frame(1))
    const reader = createReader(await response)
    expect((await reader.next()).params.data).toBe(1)
    await writer.close()
    const terminal = await reader.next()
    expect(terminal.id).toBe(1)
    expect(terminal.result.resultType).toBe('complete')
    expect(await reader.next()).toBeUndefined()
    await context.servers[0]?.disposed
    // The slot is free: a second stream is admitted at cap 1.
    const next = await openStream(context, 2)
    await next.writer.close()
    expect((await next.response).status).toBe(200)
  })

  test('handler abort() after a frame ends the response', async () => {
    const context = setup({ overrides: { maxSubscriptionExchanges: 1 } })
    const { response, writer } = await openStream(context, 1)
    void writer.write(frame(1))
    const reader = createReader(await response)
    expect((await reader.next()).params.data).toBe(1)
    await writer.abort(new Error('gone'))
    // No terminal is written after a frame: the body just ends.
    expect(await raceTimeout(reader.next(), 1000)).toBeUndefined()
    await context.servers[0]?.disposed
    const next = await openStream(context, 2)
    await next.writer.close()
    expect((await next.response).status).toBe(200)
  })

  test('handler abort() before a frame answers the error and ends the response', async () => {
    const context = setup()
    const { response, writer } = await openStream(context, 1)
    await settle()
    await writer.abort(new Error('Not found'))
    const reader = createReader(await response)
    expect(await reader.next()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: INTERNAL_ERROR, message: 'Not found' },
    })
    expect(await reader.next()).toBeUndefined()
    await context.servers[0]?.disposed
  })

  test('client abort of the POST aborts the handler signal', async () => {
    const context = setup()
    const abort = new AbortController()
    const { response, writer, opened } = await openStream(context, 1, { signal: abort.signal })
    void writer.write(frame(1))
    const reader = createReader(await response)
    expect((await reader.next()).params.data).toBe(1)
    abort.abort()
    await vi.waitFor(() => expect(opened.signal.aborted).toBe(true))
    await context.servers[0]?.disposed
  })

  test('validates Mcp-Name against the body before dispatch', async () => {
    const { handler, servers } = setup()
    const response = await handler.handleRequest(
      streamRequest(1, { headers: { 'Mcp-Name': 'other' } }),
    )
    expect(response.status).toBe(400)
    await servers[0]?.disposed
  })

  test('streaming exchanges count toward maxSubscriptionExchanges', async () => {
    const { handler } = setup({ overrides: { maxSubscriptionExchanges: 1 } })
    const listen = await handler.handleRequest(listenRequest('listen'))
    expect(listen.status).toBe(200)
    const refusedListen = await handler.handleRequest(listenRequest('listen-2'))
    const refusedStream = await handler.handleRequest(streamRequest(1))
    expect(refusedListen.status).toBe(503)
    expect(refusedStream.status).toBe(503)
    expect(refusedStream.headers.get('Retry-After')).toBe('1')
    expect(await refusedStream.text()).toBe(await refusedListen.text())
    await listen.body?.cancel()
  })

  test('disposing one per-POST server leaves another open stream and the hub attachment intact', async () => {
    const context = setup()
    const { hub, attachHub, detach, servers } = context
    expect(attachHub).toHaveBeenCalledTimes(1)
    const abort = new AbortController()
    const first = await openStream(context, 1, { signal: abort.signal })
    void first.writer.write(frame(1))
    await first.response
    const second = await openStream(context, 2)
    void second.writer.write(frame(1))
    const secondReader = createReader(await second.response)
    expect((await secondReader.next()).params.data).toBe(1)
    const listen = await context.handler.handleRequest(
      listenRequest('listen', { eventsListChanged: true }),
    )
    const listenReader = createReader(listen)
    expect((await listenReader.next()).method).toBe('notifications/subscriptions/acknowledged')

    abort.abort()
    await vi.waitFor(() => expect(first.opened.signal.aborted).toBe(true))
    await servers[0]?.disposed

    await second.writer.write(frame(7))
    expect((await secondReader.next()).params.data).toBe(7)
    expect(detach).not.toHaveBeenCalled()
    await hub?.notify('eventsListChanged', LIST_CHANGED)
    expect((await listenReader.next()).method).toBe('notifications/events/list_changed')
    await secondReader.cancel()
    await listenReader.cancel()
  })

  test('the per-POST listen server and the shared hub get the same extensions', async () => {
    const { handler, hub } = setup()
    const listen = await handler.handleRequest(listenRequest('listen', { eventsListChanged: true }))
    const reader = createReader(listen)
    const ack = await reader.next()
    expect(ack.params.notifications).toEqual({ eventsListChanged: true })
    // Ack-first: the entry registers only after the acknowledgement is written.
    await settle()
    await hub?.notify('eventsListChanged', LIST_CHANGED)
    const notification = await reader.next()
    expect(notification.method).toBe('notifications/events/list_changed')
    expect(notification.params._meta[META_SUBSCRIPTION_ID]).toBe('listen')
    await reader.cancel()
  })

  test('streams without a configured hub', async () => {
    const context = setup({ hub: false })
    const { response, writer } = await openStream(context, 1)
    void writer.write(frame(1))
    const reader = createReader(await response)
    expect((await reader.next()).params.data).toBe(1)
    const pending = reader.next()
    expect(await raceTimeout(pending, 100)).toBe('timeout')
    await writer.close()
    expect((await pending).result.resultType).toBe('complete')
    expect(await reader.next()).toBeUndefined()
  })

  test('handler abort() after a frame ends the response without a configured hub', async () => {
    const context = setup({ hub: false })
    const { response, writer } = await openStream(context, 1)
    void writer.write(frame(1))
    const reader = createReader(await response)
    expect((await reader.next()).params.data).toBe(1)
    await writer.abort(new Error('gone'))
    expect(await raceTimeout(reader.next(), 1000)).toBeUndefined()
    await context.servers[0]?.disposed
  })

  test('a stream silent past the stateless response deadline is not timed out', async () => {
    const context = setup()
    const { response, writer } = await openStream(context, 1)
    // `statelessTimeoutMs` is 50: an ordinary exchange would have answered `504` by now.
    await new Promise((resolve) => setTimeout(resolve, 150))
    void writer.write(frame(1))
    const opened = await response
    expect(opened.status).toBe(200)
    const reader = createReader(opened)
    expect((await reader.next()).params.data).toBe(1)
    await reader.cancel()
  })

  test('an open stream holds a maxSubscriptionExchanges slot, not a maxStatelessExchanges one', async () => {
    const context = setup({
      overrides: { maxSubscriptionExchanges: 1, maxStatelessExchanges: 1 },
    })
    const { response, writer } = await openStream(context, 1)
    void writer.write(frame(1))
    const reader = createReader(await response)
    expect((await reader.next()).params.data).toBe(1)

    const listen = await context.handler.handleRequest(listenRequest('listen'))
    expect(listen.status).toBe(503)
    expect(await listen.text()).toBe('Too many subscription exchanges')

    const discover = await context.handler.handleRequest(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          ...mcpHeaders('server/discover'),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'server/discover',
          params: { _meta: META },
        }),
      }),
    )
    expect(discover.status).toBe(200)
    await discover.text()
    await reader.cancel()
  })
})

describe('streaming extension methods on shutdown', () => {
  test('a stream POST is refused while shutting down, like listen', async () => {
    const { handler } = setup()
    await handler.shutdown()
    const listen = await handler.handleRequest(listenRequest('listen'))
    const stream = await handler.handleRequest(streamRequest(1))
    expect(listen.status).toBe(503)
    expect(stream.status).toBe(503)
    expect(await stream.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: (await listen.json()).error,
    })
  })

  test('shutdown writes the terminal of an open stream', async () => {
    const context = setup()
    const { response, writer } = await openStream(context, 1)
    void writer.write(frame(1))
    const reader = createReader(await response)
    expect((await reader.next()).params.data).toBe(1)
    await context.handler.shutdown()
    const terminal = await reader.next()
    expect(terminal.id).toBe(1)
    expect(terminal.result.resultType).toBe('complete')
    expect(await reader.next()).toBeUndefined()
  })

  test('a stream server whose dispose rejects does not fail shutdown', async () => {
    const context = setup()
    // A session, whose server only the `sessions.dispose()` after the stream servers disposes.
    const initialized = await context.handler.handleRequest(initializeRequest())
    expect(initialized.status).toBe(200)
    const session = context.servers.at(-1) as ContextServer
    const { response, writer } = await openStream(context, 1)
    void writer.write(frame(1))
    await response
    const server = context.servers.at(-1) as ContextServer
    expect(server).not.toBe(session)
    const dispose = vi.spyOn(server, 'dispose').mockRejectedValueOnce(new Error('dispose failed'))
    let sessionDisposed = false
    void session.disposed.then(() => {
      sessionDisposed = true
    })
    await expect(context.handler.shutdown()).resolves.toBeUndefined()
    expect(dispose).toHaveBeenCalled()
    await settle()
    expect(sessionDisposed).toBe(true)
    dispose.mockRestore()
    await server.dispose()
  })

  test('events/stream answers 403 insufficient_scope before its handler runs', async () => {
    const context = setup({ extension: { scopes: ['events:read'] } })
    const response = await context.handler.handleRequest(streamRequest(7), {
      auth: { subject: 'alice', scopes: ['other'] },
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"')
    const body = (await response.json()) as { id: unknown; error: { data: unknown } }
    expect(body.id).toBe(7)
    expect(body.error.data).toEqual({ error: 'insufficient_scope', scopes: ['events:read'] })
    expect(await raceTimeout(context.nextOpened(), 50)).toBe('timeout')
  })

  test('events/stream runs for a token holding the extension scopes', async () => {
    const context = setup({ extension: { scopes: ['events:read'] } })
    const response = context.handler.handleRequest(streamRequest(8), {
      auth: { subject: 'alice', scopes: ['events:read'] },
    })
    const opened = await context.nextOpened()
    const writer = opened.stream.writable.getWriter()
    void writer.write(frame(1))
    const reader = createReader(await response)
    expect((await reader.next()).params.data).toBe(1)
    await writer.close()
    expect((await reader.next()).id).toBe(8)
  })
})
