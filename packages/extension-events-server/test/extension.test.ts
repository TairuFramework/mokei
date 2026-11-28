import { DirectTransports } from '@enkaku/transport'
import type { ClientMessage, ClientRequest, ServerMessage } from '@mokei/context-protocol'
import {
  EVENTS_ACTIVE_METHOD,
  EVENTS_ERROR,
  EVENTS_ERROR_METHOD,
  EVENTS_EVENT_METHOD,
  EVENTS_EXTENSION,
  EVENTS_HEARTBEAT_METHOD,
  EVENTS_LIST_CHANGED_METHOD,
  EVENTS_TERMINATED_METHOD,
  INTERNAL_ERROR,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  META_SUBSCRIPTION_ID,
  METHOD_NOT_FOUND,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { ContextServer, type ServerConfig } from '@mokei/context-server'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createEventCatalog, type EventCatalog, type EventTypeDefinition } from '../src/catalog.js'
import { type EventsServerExtensionOptions, eventsServerExtension } from '../src/extension.js'
import { createMemoryEventStore, type EventStore } from '../src/store.js'

// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary message shapes
type Message = Record<string, any>

const META = {
  _meta: { [META_PROTOCOL_VERSION]: '2026-07-28', [META_CLIENT_CAPABILITIES]: {} },
}

const ORDER: EventTypeDefinition = {
  name: 'order.created',
  description: 'An order was created.',
  inputSchema: { type: 'object', properties: { customer: { type: 'string' } } },
  payloadSchema: {
    type: 'object',
    properties: { orderId: { type: 'string' }, customer: { type: 'string' } },
    required: ['orderId'],
  },
  matches: (args, data) => args.customer == null || args.customer === data.customer,
}

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

/** Yields one macrotask, letting pending writes and handler continuations run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

type Setup = {
  types?: ReadonlyArray<EventTypeDefinition>
  store?: EventStore
  options?: EventsServerExtensionOptions
  protocolVersions?: ServerConfig['protocolVersions']
  cache?: ServerConfig['cache']
}

function setup(config: Setup = {}) {
  const catalog = createEventCatalog({ types: config.types ?? [ORDER], store: config.store })
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const server = new ContextServer({
    name: 'events-test',
    version: '1.0.0',
    protocolVersions: config.protocolVersions ?? ['2026-07-28'],
    cache: config.cache,
    subscriptions: true,
    extensions: [eventsServerExtension(catalog, config.options)],
    transport: transports.server,
  })
  cleanup.push(() => transports.dispose())
  cleanup.push(() => server.dispose())

  // Every message the server writes, in order, taken by predicate.
  const inbox: Array<Message> = []
  const waiters: Array<{ match: (message: Message) => boolean; resolve: (m: Message) => void }> = []
  void (async () => {
    for (;;) {
      const next = await transports.client.read()
      if (next.done) return
      const message = next.value as Message
      const index = waiters.findIndex((waiter) => waiter.match(message))
      if (index >= 0) {
        waiters.splice(index, 1)[0]?.resolve(message)
      } else {
        inbox.push(message)
      }
    }
  })()
  const take = (match: (message: Message) => boolean): Promise<Message> => {
    const index = inbox.findIndex(match)
    if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0] as Message)
    return new Promise((resolve) => waiters.push({ match, resolve }))
  }
  /** Messages already received for request `id`, without waiting. */
  const pending = (id: number): Array<Message> => inbox.filter((m) => belongsTo(m, id))

  let nextID = 0
  const send = (method: string, params: Record<string, unknown> = {}): number => {
    const id = ++nextID
    transports.client.write({
      jsonrpc: '2.0',
      id,
      method,
      // A `_meta` in `params` replaces the default `2026-07-28` one.
      params: { ...META, ...params },
    } as ClientRequest)
    return id
  }
  const call = (method: string, params: Record<string, unknown> = {}): Promise<Message> => {
    const id = send(method, params)
    return take((message) => message.id === id)
  }
  /** The next frame (notification or terminal) of request `id`. */
  const frame = (id: number): Promise<Message> => take((message) => belongsTo(message, id))
  const cancel = (id: number): void => {
    transports.client.write({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: id },
    } as ClientMessage)
  }

  return { catalog, server, send, call, frame, take, pending, cancel }
}

/**
 * Holds every notification write of `server` until released: a consumer that drains only as
 * fast as the test says. `open()` releases the held writes and stops gating.
 */
function gateFrames(server: ContextServer) {
  const write = server._write.bind(server)
  const gates: Array<() => void> = []
  let gating = true
  server._write = async (message) => {
    if (gating && 'method' in message) {
      await new Promise<void>((resolve) => gates.push(resolve))
    }
    await write(message)
  }
  return {
    /** Resolves once at least one write is held. */
    async waitHeld(): Promise<void> {
      while (gates.length === 0) await settle()
    },
    release(): void {
      gates.shift()?.()
    },
    open(): void {
      gating = false
      for (const release of gates.splice(0)) release()
    },
  }
}

function belongsTo(message: Message, id: number): boolean {
  return message.id === id || message.params?._meta?.[META_SUBSCRIPTION_ID] === id
}

async function emitOrders(catalog: EventCatalog, count: number, customer = 'alice') {
  const emitted = []
  for (let i = 0; i < count; i++) {
    emitted.push(await catalog.emit('order.created', { orderId: `o-${i}`, customer }))
  }
  return emitted
}

describe('events/list', () => {
  test('events/list pages like tools/list and carries cache hints', async () => {
    const { call } = setup({ cache: { ttlMs: 10, cacheScope: 'private' } })
    const { result } = await call('events/list')
    expect(result.events).toEqual([
      {
        name: 'order.created',
        description: 'An order was created.',
        delivery: ['poll', 'push'],
        inputSchema: ORDER.inputSchema,
        payloadSchema: ORDER.payloadSchema,
      },
    ])
    expect(result.nextCursor).toBeUndefined()
    expect(result.ttlMs).toBe(10)
    expect(result.cacheScope).toBe('private')
  })

  test('discover declares listChanged', async () => {
    const { call } = setup()
    const { result } = await call('server/discover')
    expect(result.capabilities.extensions[EVENTS_EXTENSION]).toEqual({ listChanged: true })
  })
})

describe('events/poll', () => {
  const poll = (cursor: string | null, extra: Record<string, unknown> = {}) => ({
    name: 'order.created',
    arguments: {},
    cursor,
    ...extra,
  })

  test('poll unknown name → -32023', async () => {
    const { call } = setup()
    const { error } = await call('events/poll', { ...poll(null), name: 'nope' })
    expect(error.code).toBe(EVENTS_ERROR.NOT_FOUND)
  })

  test('poll type without poll delivery → -32026', async () => {
    const { call } = setup({ types: [{ ...ORDER, delivery: ['push'] }] })
    const { error } = await call('events/poll', poll(null))
    expect(error.code).toBe(EVENTS_ERROR.UNSUPPORTED)
  })

  test('authorize throwing Forbidden → -32024', async () => {
    const authorize = vi.fn(() => {
      throw new RPCError({ code: EVENTS_ERROR.FORBIDDEN, message: 'Forbidden' })
    })
    const { call } = setup({ types: [{ ...ORDER, authorize }] })
    const { error } = await call('events/poll', poll(null, { arguments: { customer: 'bob' } }))
    expect(error.code).toBe(EVENTS_ERROR.FORBIDDEN)
    expect(authorize).toHaveBeenCalledWith({ customer: 'bob' }, undefined)
  })

  test('invalid arguments → INVALID_PARAMS', async () => {
    const { call } = setup()
    const { error } = await call('events/poll', poll(null, { arguments: { customer: 1 } }))
    expect(error.code).toBe(-32602)
  })

  test('poll cursor null returns no events and the head cursor', async () => {
    const { call, catalog } = setup()
    const empty = await call('events/poll', poll(null))
    expect(empty.result).toMatchObject({
      events: [],
      cursor: null,
      truncated: false,
      hasMore: false,
      nextPollMs: 5000,
    })
    await emitOrders(catalog, 2)
    const { result } = await call('events/poll', poll(null))
    expect(result.events).toEqual([])
    expect(result.cursor).toBe(await catalog.store.head('order.created'))
    expect(result.cursor).not.toBeNull()
  })

  test('poll caps maxEvents at maxEventsPerPoll and sets hasMore', async () => {
    const { call, catalog } = setup({ options: { maxEventsPerPoll: 2, nextPollMs: 1234 } })
    const start = await catalog.store.head('order.created')
    const emitted = await emitOrders(catalog, 3)
    const first = await call('events/poll', poll(start ?? 'unknown', { maxEvents: 10 }))
    // An unknown cursor reads from the oldest retained event.
    expect(first.result.events.map((e: Message) => e.eventId)).toEqual(
      emitted.slice(0, 2).map((e) => e.eventId),
    )
    expect(first.result.events[0].cursor).toBeUndefined()
    expect(first.result.hasMore).toBe(true)
    expect(first.result.nextPollMs).toBe(1234)
    const second = await call('events/poll', poll(first.result.cursor))
    expect(second.result.events.map((e: Message) => e.eventId)).toEqual([emitted[2]?.eventId])
    expect(second.result.hasMore).toBe(false)
    expect(second.result.truncated).toBe(false)
  })

  test('maxAgeMs skips older occurrences and sets truncated', async () => {
    const { call, catalog } = setup()
    const { result: head } = await call('events/poll', poll(null))
    const old = new Date(Date.now() - 60_000).toISOString()
    await catalog.emit('order.created', { orderId: 'old' }, { timestamp: old })
    const recent = await catalog.emit('order.created', { orderId: 'recent' })
    const all = await call('events/poll', poll(head.cursor ?? 'x'))
    expect(all.result.events).toHaveLength(2)
    expect(all.result.truncated).toBe(true)
    const { result } = await call('events/poll', poll(head.cursor ?? 'x', { maxAgeMs: 10_000 }))
    expect(result.events.map((e: Message) => e.eventId)).toEqual([recent.eventId])
    expect(result.truncated).toBe(true)
  })

  test('poll result has no cache hints', async () => {
    const { call } = setup({ cache: { ttlMs: 10, cacheScope: 'private' } })
    const { result } = await call('events/poll', poll(null))
    expect(result.ttlMs).toBeUndefined()
    expect(result.cacheScope).toBeUndefined()
  })

  test('matches filters occurrences by arguments', async () => {
    const { call, catalog } = setup()
    const { result: head } = await call('events/poll', poll(null))
    const [alice] = await emitOrders(catalog, 1, 'alice')
    await emitOrders(catalog, 1, 'bob')
    const { result } = await call(
      'events/poll',
      poll(head.cursor ?? 'x', { arguments: { customer: 'alice' } }),
    )
    expect(result.events.map((e: Message) => e.eventId)).toEqual([alice?.eventId])
    // The cursor moved past the filtered occurrence.
    expect(result.cursor).toBe(await catalog.store.head('order.created'))
  })
})

describe('events/stream', () => {
  const stream = (cursor: string | null, extra: Record<string, unknown> = {}) => ({
    name: 'order.created',
    arguments: {},
    cursor,
    ...extra,
  })

  test('stream errors before opening answer as plain errors', async () => {
    const { call } = setup({ types: [{ ...ORDER, delivery: ['poll'] }] })
    expect((await call('events/stream', { ...stream(null), name: 'nope' })).error.code).toBe(
      EVENTS_ERROR.NOT_FOUND,
    )
    expect((await call('events/stream', stream(null))).error.code).toBe(EVENTS_ERROR.UNSUPPORTED)
  })

  test('stream writes active first with granted heartbeat clamped to [5000, 300000]', async () => {
    const { send, frame, catalog } = setup()
    await emitOrders(catalog, 1)
    const head = await catalog.store.head('order.created')
    for (const [requested, granted] of [
      [undefined, 30_000],
      [1, 5_000],
      [10_000_000, 300_000],
      [42_000, 42_000],
    ] as const) {
      const id = send('events/stream', stream(null, { heartbeatMs: requested }))
      const active = await frame(id)
      expect(active.method).toBe(EVENTS_ACTIVE_METHOD)
      expect(active.params).toMatchObject({ cursor: head, truncated: false, heartbeatMs: granted })
    }
  })

  test('stream replays after cursor then delivers live events', async () => {
    const { send, frame, catalog } = setup()
    const [, ...replayed] = await emitOrders(catalog, 3)
    const { events } = await catalog.store.read({
      name: 'order.created',
      after: null,
      limit: 1,
    })
    const id = send('events/stream', stream(events[0]?.cursor ?? null))
    const active = await frame(id)
    expect(active.method).toBe(EVENTS_ACTIVE_METHOD)
    expect(active.params.cursor).toBe(events[0]?.cursor)
    expect(active.params.truncated).toBe(false)
    for (const expected of replayed) {
      const event = await frame(id)
      expect(event.method).toBe(EVENTS_EVENT_METHOD)
      expect(event.params.eventId).toBe(expected.eventId)
      expect(event.params.cursor).toEqual(expect.any(String))
    }
    const [live] = await emitOrders(catalog, 1)
    const event = await frame(id)
    expect(event.params.eventId).toBe(live?.eventId)
    expect(event.params.data).toEqual(live?.data)
  })

  test('event emitted during replay appears exactly once', async () => {
    const { send, frame, catalog, server } = setup()
    const before = await emitOrders(catalog, 5)
    const gate = gateFrames(server)
    const id = send('events/stream', stream('unknown-cursor'))
    await gate.waitHeld()
    gate.release()
    const active = await frame(id)
    expect(active.params.truncated).toBe(true)
    await gate.waitHeld()
    gate.release()
    const ids: Array<string> = [(await frame(id)).params.eventId]
    // Emitted while the replay is held after its first event.
    const during = await emitOrders(catalog, 2)
    gate.open()
    while (ids.length < 7) {
      ids.push((await frame(id)).params.eventId)
    }
    expect(ids).toEqual([...before, ...during].map((e) => e.eventId))
    await settle()
    expect(new Set(ids).size).toBe(7)
  })

  test('heartbeat carries latest cursor', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { send, frame, catalog, pending } = setup({
      options: { heartbeatMs: { default: 5_000, min: 1_000, max: 10_000 } },
    })
    const id = send('events/stream', stream(null))
    const active = await frame(id)
    expect(active.params.heartbeatMs).toBe(5_000)
    await catalog.emit('order.created', { orderId: 'o-1', customer: 'alice' })
    expect((await frame(id)).method).toBe(EVENTS_EVENT_METHOD)
    await settle()
    expect(pending(id)).toEqual([])
    vi.advanceTimersByTime(5_000)
    const beat = await frame(id)
    expect(beat.method).toBe(EVENTS_HEARTBEAT_METHOD)
    expect(beat.params.cursor).toBe(await catalog.store.head('order.created'))
  })

  test('heartbeat cursor moves past occurrences matches filtered out', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { send, frame, catalog } = setup()
    const id = send('events/stream', stream(null, { arguments: { customer: 'alice' } }))
    await frame(id)
    await emitOrders(catalog, 1, 'bob')
    await settle()
    vi.advanceTimersByTime(30_000)
    const beat = await frame(id)
    expect(beat.method).toBe(EVENTS_HEARTBEAT_METHOD)
    expect(beat.params.cursor).toBe(await catalog.store.head('order.created'))
  })

  test('catalog.remove terminates open streams with -32023', async () => {
    const { send, frame, catalog } = setup()
    const first = send('events/stream', stream(null))
    const second = send('events/stream', stream(null))
    await frame(first)
    await frame(second)
    catalog.remove('order.created')
    for (const id of [first, second]) {
      const terminated = await frame(id)
      expect(terminated.method).toBe(EVENTS_TERMINATED_METHOD)
      expect(terminated.params.error.code).toBe(EVENTS_ERROR.NOT_FOUND)
      const terminal = await frame(id)
      expect(terminal.id).toBe(id)
      expect(terminal.result.resultType).toBe('complete')
    }
  })

  test('tail falling behind retention terminates with -32025', async () => {
    const store = createMemoryEventStore({ maxEventsPerType: 2 })
    const { send, frame, catalog, server } = setup({ store })
    const id = send('events/stream', stream(null))
    await frame(id)
    // Hold frame writes so the consumer cannot drain the tail.
    const gate = gateFrames(server)
    // The first event is pulled and stuck in its write; the next ones evict the tail position.
    await emitOrders(catalog, 1)
    await gate.waitHeld()
    await emitOrders(catalog, 4)
    gate.open()
    const frames: Array<Message> = []
    for (;;) {
      const next = await frame(id)
      frames.push(next)
      if (next.id === id) break
    }
    const terminated = frames.find((f) => f.method === EVENTS_TERMINATED_METHOD)
    expect(terminated?.params.error.code).toBe(EVENTS_ERROR.RESOURCE_EXHAUSTED)
    expect(frames.at(-1)?.result.resultType).toBe('complete')
    expect(frames.at(-2)).toBe(terminated)
  })

  test('a store tail that ends terminates the stream with INTERNAL_ERROR', async () => {
    const store = createMemoryEventStore()
    store.tail = () => new ReadableStream({ start: (controller) => controller.close() })
    const { send, frame } = setup({ store })
    const id = send('events/stream', stream(null))
    expect((await frame(id)).method).toBe(EVENTS_ACTIVE_METHOD)
    const terminated = await frame(id)
    expect(terminated.method).toBe(EVENTS_TERMINATED_METHOD)
    expect(terminated.params.error).toEqual({
      code: INTERNAL_ERROR,
      message: 'Event store tail ended',
    })
    const terminal = await frame(id)
    expect(terminal.id).toBe(id)
    expect(terminal.result.resultType).toBe('complete')
  })

  test('client cancel mid-replay releases the tail and writes nothing after', async () => {
    const store = createMemoryEventStore()
    const tail = store.tail.bind(store)
    const signals: Array<AbortSignal> = []
    store.tail = (params) => {
      signals.push(params.signal)
      return tail(params)
    }
    const { send, frame, catalog, server, pending, cancel } = setup({ store })
    const emitted = await emitOrders(catalog, 50)
    const late = new Set(emitted.slice(2).map((event) => event.eventId))
    // Hold frames so the replay is still in progress when the cancel lands.
    const gate = gateFrames(server)
    const id = send('events/stream', stream('unknown'))
    await gate.waitHeld()
    gate.release()
    expect((await frame(id)).method).toBe(EVENTS_ACTIVE_METHOD)
    await gate.waitHeld()
    gate.release()
    const first = await frame(id)
    expect(first.method).toBe(EVENTS_EVENT_METHOD)
    expect(first.params).toMatchObject({ eventId: emitted[0]?.eventId })
    await gate.waitHeld()
    cancel(id)
    await settle()
    expect(signals[0]?.aborted).toBe(true)
    gate.open()
    await settle()
    await emitOrders(catalog, 1)
    await settle()
    // At most the frame already in flight when the cancel landed; no terminal, no new events.
    const after = pending(id)
    expect(after.every((m) => m.id == null)).toBe(true)
    expect(after.length).toBeLessThanOrEqual(1)
    // The one frame in flight, if delivered, is the next replayed event: nothing past it.
    for (const message of after) {
      const eventId = (message.params as { eventId?: string } | undefined)?.eventId
      expect(eventId).toBe(emitted[1]?.eventId)
      expect(late.has(String(eventId))).toBe(false)
    }
  })

  test.each([
    { default: Number.NaN, min: 5_000, max: 300_000 },
    { default: 30_000, min: 0, max: 300_000 },
    { default: 30_000, min: 5_000, max: Number.POSITIVE_INFINITY },
    { default: -1, min: 5_000, max: 300_000 },
    { default: 30_000, min: 10_000, max: 5_000 },
  ])('heartbeatMs %o throws TypeError', (heartbeatMs) => {
    const catalog = createEventCatalog({ types: [] })
    expect(() => eventsServerExtension(catalog, { heartbeatMs })).toThrow(TypeError)
  })

  test('matches throwing sends notifications/events/error and the stream continues', async () => {
    const matches = vi.fn((_args: Record<string, unknown>, data: Record<string, unknown>) => {
      if (data.orderId === 'bad') throw new Error('matches failed')
      return true
    })
    const { send, frame, catalog } = setup({ types: [{ ...ORDER, matches }] })
    const id = send('events/stream', stream(null))
    await frame(id)
    await catalog.emit('order.created', { orderId: 'bad' })
    const good = await catalog.emit('order.created', { orderId: 'good' })
    const error = await frame(id)
    expect(error.method).toBe(EVENTS_ERROR_METHOD)
    expect(error.params.error).toEqual({ code: INTERNAL_ERROR, message: 'matches failed' })
    const event = await frame(id)
    expect(event.method).toBe(EVENTS_EVENT_METHOD)
    expect(event.params.eventId).toBe(good.eventId)
  })

  test('stream terminal has no cache hints', async () => {
    const { send, frame, catalog } = setup({ cache: { ttlMs: 10, cacheScope: 'private' } })
    const id = send('events/stream', stream(null))
    await frame(id)
    catalog.remove('order.created')
    await frame(id)
    const terminal = await frame(id)
    expect(terminal.result.resultType).toBe('complete')
    expect(terminal.result.ttlMs).toBeUndefined()
    expect(terminal.result.cacheScope).toBeUndefined()
  })
})

describe('gating and list changes', () => {
  test('events/* is METHOD_NOT_FOUND on 2025-11-25', async () => {
    const { take, send } = setup({ protocolVersions: ['2025-11-25', '2026-07-28'] })
    const init = send('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
      _meta: {},
    })
    const initialized = await take((m) => m.id === init)
    expect(initialized.result.capabilities.extensions?.[EVENTS_EXTENSION]).toBeUndefined()
    const _meta = { [META_PROTOCOL_VERSION]: '2025-11-25', [META_CLIENT_CAPABILITIES]: {} }
    for (const method of ['events/list', 'events/poll', 'events/stream']) {
      const subscription = { name: 'order.created', arguments: {}, cursor: null }
      const id = send(method, method === 'events/list' ? { _meta } : { ...subscription, _meta })
      const response = await take((m) => m.id === id)
      expect(response.error).toMatchObject({ code: METHOD_NOT_FOUND })
    }
  })

  test('events/* in a bare 2025-11-25 envelope is METHOD_NOT_FOUND', async () => {
    // No protocol `_meta`: the frame fits no revision's request schema, yet the method is what is
    // wrong. (`send` stamps the `2026-07-28` `_meta` unless `params` carries its own.)
    const { take, send } = setup({ protocolVersions: ['2025-11-25', '2026-07-28'] })
    const init = send('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    })
    await take((m) => m.id === init)
    for (const method of ['events/list', 'events/poll', 'events/stream']) {
      const subscription = { name: 'order.created', arguments: {}, cursor: null }
      const id = send(
        method,
        method === 'events/list' ? { _meta: {} } : { ...subscription, _meta: {} },
      )
      const response = await take((m) => m.id === id)
      expect(response.error).toEqual({
        code: METHOD_NOT_FOUND,
        message: `Unsupported method: ${method}`,
      })
    }
  })

  test('attachHub notifies once per list change and detaches', async () => {
    const catalog = createEventCatalog({ types: [ORDER] })
    const extension = eventsServerExtension(catalog)
    const notify = vi.fn(async () => {})
    const detach = extension.attachHub?.({ notify })
    catalog.define({ ...ORDER, name: 'order.shipped' })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith('eventsListChanged', {
      jsonrpc: '2.0',
      method: EVENTS_LIST_CHANGED_METHOD,
      params: {},
    })
    detach?.()
    catalog.remove('order.shipped')
    expect(notify).toHaveBeenCalledTimes(1)
  })

  test('list_changed reaches an opted-in listener once per hub', async () => {
    const { send, frame, catalog, pending } = setup()
    const optedIn = send('subscriptions/listen', { notifications: { eventsListChanged: true } })
    const other = send('subscriptions/listen', { notifications: { toolsListChanged: true } })
    const ack = await frame(optedIn)
    expect(ack.params.notifications).toEqual({ eventsListChanged: true })
    await frame(other)
    await settle()
    catalog.define({ ...ORDER, name: 'order.shipped' })
    const changed = await frame(optedIn)
    expect(changed.method).toBe(EVENTS_LIST_CHANGED_METHOD)
    await settle()
    expect(pending(optedIn)).toEqual([])
    expect(pending(other)).toEqual([])
  })
})
