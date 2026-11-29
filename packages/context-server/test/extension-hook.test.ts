import { DirectTransports } from '@enkaku/transport'
import type {
  ClientMessage,
  ClientRequest,
  ServerMessage,
  ServerNotification,
} from '@mokei/context-protocol'
import {
  EVENTS_LIST_CHANGED_METHOD,
  type ExtensionDefinition,
  INVALID_PARAMS,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  META_SUBSCRIPTION_ID,
  METHOD_NOT_FOUND,
  TASKS,
  TASKS_EXTENSION,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { EventEmitter } from '@sozai/event'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { applyCacheHints } from '../src/cache.js'
import type { ExtensionHub, ServerExtension } from '../src/extension.js'
import { ContextServer, type ServerConfig, type ServerEvents } from '../src/server.js'
import { createSubscriptionHub, type SubscriptionHub } from '../src/subscriptions.js'
import { createTaskManager } from '../src/task-manager.js'

type Response = {
  error?: { code: number; message: string; data?: unknown }
  // biome-ignore lint/suspicious/noExplicitAny: test helper reads arbitrary result shapes
  result?: Record<string, any>
}

/** Claims real `2026-07-28` wire methods the core `switch` leaves to an extension. */
const TEST_EXT: ExtensionDefinition = {
  id: 'test/ext',
  protocolVersions: new Set(['2026-07-28']),
  clientMethods: new Set(['skills/list', 'skills/get']),
  serverMethods: new Set(),
  clientDeclaration: 'none',
  listenFilterKeys: new Set(['eventsListChanged']),
}

const META = {
  _meta: { [META_PROTOCOL_VERSION]: '2026-07-28', [META_CLIENT_CAPABILITIES]: {} },
}

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

type Setup = Partial<Omit<ServerConfig, 'name' | 'version'>> & {
  subscriptionHub?: SubscriptionHub
}

function serve(config: Setup = {}): {
  server: ContextServer
  transports: DirectTransports<ServerMessage, ClientMessage>
} {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  cleanup.push(() => transports.dispose())
  const server = new ContextServer({
    name: 'extension-hook-test',
    version: '1.0.0',
    protocolVersions: ['2026-07-28'],
    _registry: [TEST_EXT],
    ...config,
    transport: transports.server,
  })
  cleanup.push(() => server.dispose())
  return { server, transports }
}

function create(config: Setup = {}): ContextServer {
  const { server, transports } = serve(config)
  let nextID = 0
  requesters.set(server, async (method, params = {}) => {
    transports.client.write({ jsonrpc: '2.0', id: ++nextID, method, params } as ClientRequest)
    const frame = await transports.client.read()
    return frame.value as Response
  })
  return server
}

type Request = (method: string, params?: Record<string, unknown>) => Promise<Response>
const requesters = new WeakMap<ContextServer, Request>()

function setup(config: Setup = {}): Request {
  return requesters.get(create(config)) as Request
}

function extension(overrides: Partial<ServerExtension> = {}): ServerExtension {
  return {
    definition: TEST_EXT,
    handlers: { 'skills/list': () => ({ skills: [{ name: 'from-handler' }] }) },
    ...overrides,
  }
}

const provider = {
  owns: (uri: string) => uri.startsWith('test://'),
  read: (uri: string) => {
    if (uri !== 'test://a') {
      throw new RPCError({ code: INVALID_PARAMS, message: `Resource not found: ${uri}` })
    }
    return { uri, text: 'from-provider' }
  },
}

describe('server extension hook', () => {
  test('dispatches an extension method to its handler', async () => {
    const handler = vi.fn(() => ({ skills: [] }))
    const request = setup({ extensions: [extension({ handlers: { 'skills/list': handler } })] })
    const response = await request('skills/list', META)
    expect(response.error).toBeUndefined()
    expect(response.result).toMatchObject({ skills: [], ttlMs: 0, cacheScope: 'private' })
    expect(handler).toHaveBeenCalledOnce()
  })

  // The two tests below cover a missing handler; the core fallthrough also answers METHOD_NOT_FOUND
  // for these methods, so the gate test below is the one that tells the two apart.
  test('extension method without handler is METHOD_NOT_FOUND', async () => {
    const request = setup({ extensions: [extension()] })
    const response = await request('skills/get', { uri: 'skill://x/SKILL.md', ...META })
    expect(response.error?.code).toBe(METHOD_NOT_FOUND)
  })

  test('hook gate refuses a method the core switch would answer', async () => {
    // `tools/list` is answered by the core `switch`, so METHOD_NOT_FOUND can only come from the
    // gate.
    const claimsToolsList: ExtensionDefinition = {
      ...TEST_EXT,
      clientMethods: new Set(['tools/list']),
    }
    const request = setup({
      tools: {},
      _registry: [claimsToolsList],
      extensions: [{ definition: claimsToolsList, handlers: {} }],
    })
    const response = await request('tools/list', META)
    expect(response.error?.code).toBe(METHOD_NOT_FOUND)
  })

  test('extension method with an undefined handler is METHOD_NOT_FOUND', async () => {
    const request = setup({
      extensions: [
        extension({
          handlers: { 'skills/list': () => ({ skills: [] }), 'skills/get': undefined },
        }),
      ],
    })
    const response = await request('skills/get', { uri: 'skill://x/SKILL.md', ...META })
    expect(response.error?.code).toBe(METHOD_NOT_FOUND)
  })

  test('applyCacheHints caches extra methods', () => {
    expect(applyCacheHints('x/y', {}, undefined)).toEqual({})
    expect(applyCacheHints('x/y', {}, { ttlMs: 5 }, new Set(['x/y']))).toEqual({
      ttlMs: 5,
      cacheScope: 'private',
    })
  })

  test('declares the extension with its settings', async () => {
    const settings = { flavour: 'vanilla' }
    const request = setup({ extensions: [extension({ settings })] })
    const response = await request('server/discover', META)
    expect(response.result?.capabilities.extensions['test/ext']).toEqual(settings)
  })

  test('capabilities.resources gives resources: {} without a resources param', async () => {
    const request = setup({
      extensions: [extension({ capabilities: { resources: true }, resources: provider })],
    })
    const discover = await request('server/discover', META)
    expect(discover.result?.capabilities.resources).toEqual({})
    const list = await request('resources/list', META)
    expect(list.result).toMatchObject({ resources: [] })
    const templates = await request('resources/templates/list', META)
    expect(templates.result).toMatchObject({ resourceTemplates: [] })
    const read = await request('resources/read', { uri: 'file:///x', ...META })
    expect(read.error).toMatchObject({
      code: INVALID_PARAMS,
      message: 'Resource not found: file:///x',
    })
  })

  test('provider owns its URIs and leaves others to resources handler', async () => {
    const read = vi.fn(({ params }: { params: { uri: string } }) => ({
      contents: [{ uri: params.uri, text: 'user' }],
    }))
    const request = setup({
      resources: { list: [{ uri: 'file:///x', name: 'x' }], read },
      extensions: [extension({ resources: provider })],
    })
    const owned = await request('resources/read', { uri: 'test://a', ...META })
    expect(owned.result?.contents).toEqual([{ uri: 'test://a', text: 'from-provider' }])
    const other = await request('resources/read', { uri: 'file:///x', ...META })
    expect(other.result?.contents).toEqual([{ uri: 'file:///x', text: 'user' }])
    expect(read).toHaveBeenCalledOnce()
    const list = await request('resources/list', META)
    expect(list.result?.resources).toEqual([{ uri: 'file:///x', name: 'x' }])
  })

  test('scopes and cache replace the server’s for extension requests', async () => {
    const scoped = create({
      resources: { scopes: ['server'], read: () => ({ contents: [] }) },
      cache: { ttlMs: 10, cacheScope: 'public' },
      extensions: [extension({ scopes: ['ext'], resources: provider, cache: { ttlMs: 99 } })],
    })
    expect(scoped.requiredScopes({ method: 'skills/list' })).toEqual(['ext'])
    expect(
      scoped.requiredScopes({ method: 'resources/read', params: { uri: 'test://a' } }),
    ).toEqual(['ext'])
    expect(
      scoped.requiredScopes({ method: 'resources/read', params: { uri: 'file:///x' } }),
    ).toEqual(['server'])
    const response = await (requesters.get(scoped) as Request)('skills/list', META)
    expect(response.result).toMatchObject({ ttlMs: 99, cacheScope: 'public' })

    const unscoped = create({
      resources: { scopes: ['server'], read: () => ({ contents: [] }) },
      extensions: [extension({ resources: provider })],
    })
    expect(unscoped.requiredScopes({ method: 'skills/list' })).toEqual([])
    expect(
      unscoped.requiredScopes({ method: 'resources/read', params: { uri: 'test://a' } }),
    ).toEqual([])
  })

  test('matches extensions by id', async () => {
    const request = setup({ extensions: [extension({ definition: { ...TEST_EXT } })] })
    const response = await request('skills/list', META)
    expect(response.error).toBeUndefined()
    expect(response.result?.skills).toEqual([{ name: 'from-handler' }])
  })

  test('rejects duplicate extension ids', () => {
    expect(() => create({ extensions: [extension(), extension()] })).toThrow(/test\/ext/)
  })

  test('tasks keep core handling', async () => {
    const tasks = createTaskManager()
    cleanup.push(() => tasks.dispose())
    const request = setup({ tasks, _registry: [TEST_EXT, TASKS], extensions: [extension()] })
    const response = await request('tasks/get', {
      taskId: 'unknown',
      _meta: {
        [META_PROTOCOL_VERSION]: '2026-07-28',
        [META_CLIENT_CAPABILITIES]: { extensions: { [TASKS_EXTENSION]: {} } },
      },
    })
    expect(response.error).toMatchObject({ code: INVALID_PARAMS, message: 'Task not found' })
  })

  test('uncached methods get no cache hints', async () => {
    const request = setup({
      extensions: [
        extension({
          uncached: ['skills/get'],
          handlers: {
            'skills/list': () => ({ skills: [] }),
            'skills/get': () => ({ skill: 'x' }),
          },
        }),
      ],
    })
    const cached = await request('skills/list', META)
    expect(cached.result).toMatchObject({ ttlMs: 0, cacheScope: 'private' })
    const uncached = await request('skills/get', { uri: 'skill://x/SKILL.md', ...META })
    expect(uncached.error).toBeUndefined()
    expect(uncached.result?.skill).toBe('x')
    expect(uncached.result).not.toHaveProperty('ttlMs')
    expect(uncached.result).not.toHaveProperty('cacheScope')
  })

  test('exposes the streaming methods of the configured extensions', () => {
    const server = create({ extensions: [extension({ streaming: ['skills/get'] })] })
    expect([...server._streamingMethods]).toEqual(['skills/get'])
    expect(create()._streamingMethods.size).toBe(0)
  })
})

/** Opens a `subscriptions/listen` stream and resolves with the acknowledged filter. */
async function listen(
  transports: DirectTransports<ServerMessage, ClientMessage>,
  id: number,
  notifications: Record<string, unknown>,
): Promise<unknown> {
  transports.client.write({
    jsonrpc: '2.0',
    id,
    method: 'subscriptions/listen',
    params: { notifications, ...META },
  } as ClientRequest)
  const ack = await transports.client.read()
  const frame = ack.value as unknown as { method: string; params: { notifications: unknown } }
  expect(frame.method).toBe('notifications/subscriptions/acknowledged')
  // Registration lands one macrotask after the client reads the ack.
  await new Promise((resolve) => setTimeout(resolve, 0))
  return frame.params.notifications
}

/** Disposes the server while reading the frames it still writes, until the stream closes. */
async function drain(
  server: ContextServer,
  transports: DirectTransports<ServerMessage, ClientMessage>,
): Promise<Array<Record<string, unknown>>> {
  const frames: Array<Record<string, unknown>> = []
  const disposing = server.dispose()
  for (;;) {
    const next = await transports.client.read()
    if (next.done) break
    frames.push(next.value as Record<string, unknown>)
  }
  await disposing
  return frames
}

const LIST_CHANGED = {
  jsonrpc: '2.0',
  method: EVENTS_LIST_CHANGED_METHOD,
} as unknown as ServerNotification

describe('extension listen filter keys', () => {
  function listening(hub: { current?: ExtensionHub }): ServerExtension {
    return extension({
      listen: { filterKeys: ['eventsListChanged'] },
      attachHub: (attached) => {
        hub.current = attached
        return () => {}
      },
    })
  }

  test('listen echoes a configured extension filter key', async () => {
    const hub: { current?: ExtensionHub } = {}
    const { server, transports } = serve({ subscriptions: true, extensions: [listening(hub)] })
    const filter = { toolsListChanged: true, eventsListChanged: true }
    expect(await listen(transports, 1, filter)).toEqual(filter)
    await drain(server, transports)
  })

  test('listen drops an extension key whose extension is not configured', async () => {
    const hub: { current?: ExtensionHub } = {}
    const owned = listening(hub)
    const shared = createSubscriptionHub({
      events: new EventEmitter<ServerEvents>(),
      extensions: [owned],
    })
    cleanup.push(() => shared.dispose())
    // The hub carries the extension, but this server is not configured with it.
    const { server, transports } = serve({ subscriptionHub: shared })
    const filter = { toolsListChanged: true, eventsListChanged: true }
    expect(await listen(transports, 1, filter)).toEqual({ toolsListChanged: true })
    await hub.current?.notify('eventsListChanged', LIST_CHANGED)
    // The hub owner ends the stream: the next frame is the terminal, not the notification.
    const ending = shared.endAllGracefully()
    const next = await transports.client.read()
    await ending
    expect(next.value).toMatchObject({ id: 1, result: {} })
    await server.dispose()
  })

  test('core filter keys still echo verbatim', async () => {
    const { server, transports } = serve({ subscriptions: true })
    const filter = {
      toolsListChanged: true,
      promptsListChanged: false,
      resourcesListChanged: true,
      resourceSubscriptions: ['file:///a'],
    }
    expect(await listen(transports, 1, filter)).toEqual(filter)
    await drain(server, transports)
  })

  test('listen echoes a key unknown to core and registry verbatim', async () => {
    const { server, transports } = serve({ subscriptions: true })
    const filter = { toolsListChanged: true, fooChanged: true }
    expect(await listen(transports, 1, filter)).toEqual(filter)
    await drain(server, transports)
  })

  test('hub.notify fans out only to opted-in listeners', async () => {
    const hub: { current?: ExtensionHub } = {}
    const { server, transports } = serve({ subscriptions: true, extensions: [listening(hub)] })
    await listen(transports, 1, { toolsListChanged: true })
    await listen(transports, 2, { eventsListChanged: true })
    const notifying = hub.current?.notify('eventsListChanged', LIST_CHANGED)
    const delivered = await transports.client.read()
    await notifying
    expect(delivered.value).toMatchObject({
      method: EVENTS_LIST_CHANGED_METHOD,
      params: { _meta: { [META_SUBSCRIPTION_ID]: 2 } },
    })
    const frames = await drain(server, transports)
    expect(frames.some((frame) => frame.method === EVENTS_LIST_CHANGED_METHOD)).toBe(false)
  })

  test('attachHub runs once per hub and detaches on hub dispose', async () => {
    const detach = vi.fn()
    const attachHub = vi.fn(() => detach)
    const ext = extension({ attachHub })

    // A server that owns its hub attaches its own extensions, and detaches on dispose.
    const owner = serve({ subscriptions: true, extensions: [ext] })
    expect(attachHub).toHaveBeenCalledOnce()
    await owner.server.dispose()
    expect(detach).toHaveBeenCalledOnce()

    attachHub.mockClear()
    detach.mockClear()

    // A shared hub attaches once; borrowing servers never attach nor detach.
    const shared = createSubscriptionHub({
      events: new EventEmitter<ServerEvents>(),
      extensions: [ext],
    })
    const first = serve({ subscriptionHub: shared, extensions: [ext] })
    const second = serve({ subscriptionHub: shared, extensions: [ext] })
    shared.attachExtensions([ext])
    expect(attachHub).toHaveBeenCalledOnce()
    await first.server.dispose()
    await second.server.dispose()
    expect(detach).not.toHaveBeenCalled()
    await shared.dispose()
    expect(detach).toHaveBeenCalledOnce()
  })
})

describe('hub extension lifecycle', () => {
  const producerEvents = [
    'resourceUpdated',
    'toolsListChanged',
    'promptsListChanged',
    'resourcesListChanged',
  ] as const

  function listeners(events: EventEmitter<ServerEvents>): number {
    return producerEvents.reduce((count, name) => count + events.listenerCount(name), 0)
  }

  test('dispose runs every detach and teardown when a detach throws', async () => {
    const events = new EventEmitter<ServerEvents>()
    const failing = new Error('detach failed')
    const first = vi.fn(() => {
      throw failing
    })
    const second = vi.fn()
    const hub = createSubscriptionHub({
      events,
      extensions: [extension({ attachHub: () => first }), extension({ attachHub: () => second })],
    })
    expect(listeners(events)).toBe(producerEvents.length)
    await expect(hub.dispose()).rejects.toBe(failing)
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
    expect(listeners(events)).toBe(0)
  })

  test('dispose reports every throwing detach together', async () => {
    const hub = createSubscriptionHub({
      events: new EventEmitter<ServerEvents>(),
      extensions: [
        extension({
          attachHub: () => () => {
            throw new Error('first')
          },
        }),
        extension({
          attachHub: () => () => {
            throw new Error('second')
          },
        }),
      ],
    })
    const error = await hub.dispose().then(
      () => null,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors.map((cause: Error) => cause.message)).toEqual([
      'first',
      'second',
    ])
  })

  test('an attachHub throw at creation detaches the attached ones and unsubscribes', () => {
    const events = new EventEmitter<ServerEvents>()
    const detach = vi.fn()
    const failing = new Error('attach failed')
    const later = vi.fn(() => () => {})
    expect(() =>
      createSubscriptionHub({
        events,
        extensions: [
          extension({ attachHub: () => detach }),
          extension({
            attachHub: () => {
              throw failing
            },
          }),
          extension({ attachHub: later }),
        ],
      }),
    ).toThrow(failing)
    expect(detach).toHaveBeenCalledOnce()
    expect(later).not.toHaveBeenCalled()
    expect(listeners(events)).toBe(0)
  })

  test('a server whose owned hub fails to attach throws and detaches the attached ones', () => {
    const detach = vi.fn()
    expect(() =>
      serve({
        subscriptions: true,
        extensions: [
          extension({ attachHub: () => detach }),
          extension({
            definition: { ...TEST_EXT, id: 'test/other' },
            attachHub: () => {
              throw new Error('attach failed')
            },
          }),
        ],
      }),
    ).toThrow('attach failed')
    expect(detach).toHaveBeenCalledOnce()
  })

  test('attachExtensions after dispose is a no-op', async () => {
    const hub = createSubscriptionHub({ events: new EventEmitter<ServerEvents>() })
    await hub.dispose()
    const attachHub = vi.fn(() => () => {})
    hub.attachExtensions([extension({ attachHub })])
    expect(attachHub).not.toHaveBeenCalled()
  })

  test('a later attachExtensions throw leaves the extension attachable again', async () => {
    const hub = createSubscriptionHub({ events: new EventEmitter<ServerEvents>() })
    const detach = vi.fn()
    let fail = true
    const ext = extension({
      attachHub: () => {
        if (fail) throw new Error('attach failed')
        return detach
      },
    })
    expect(() => hub.attachExtensions([ext])).toThrow('attach failed')
    fail = false
    hub.attachExtensions([ext])
    await hub.dispose()
    expect(detach).toHaveBeenCalledOnce()
  })
})
