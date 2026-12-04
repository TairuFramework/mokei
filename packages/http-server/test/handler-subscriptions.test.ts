import { METHOD_NOT_FOUND, TASKS_EXTENSION } from '@mokei/context-protocol'
import {
  ContextServer,
  createSubscriptionHub,
  createTaskManager,
  type ServerConfig,
  type ServerEvents,
  type SubscriptionHub,
  type TaskHandle,
} from '@mokei/context-server'
import { EventEmitter } from '@sozai/event'
import { describe, expect, test } from 'vitest'

import { createHTTPHandler, type HTTPHandlerParams } from '../src/handler.js'
import { mcpHeaders } from './mcp-headers.js'

const SERVER_CONFIG: ServerConfig = {
  name: 'listen-test-server',
  version: '1.0.0',
  protocolVersions: ['2026-07-28', '2025-11-25'],
  resources: {
    read: async () => ({ contents: [] }),
  },
  tools: {
    echo: {
      description: 'Echo input',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      handler: async ({ input }) => ({
        content: [{ type: 'text', text: (input as { text: string }).text }],
      }),
    },
  },
}

function createStubDurableHub(): {
  hub: SubscriptionHub
  emitResourceUpdated: (uri: string) => Promise<void>
} {
  const emitter = new EventEmitter<ServerEvents>()
  const hub = createSubscriptionHub({ events: emitter })
  return { hub, emitResourceUpdated: (uri: string) => emitter.emit('resourceUpdated', { uri }) }
}

function createHandler(overrides?: Partial<HTTPHandlerParams>) {
  return createHTTPHandler({
    createServer: ({ transport, subscriptionHub, connectionID }) =>
      new ContextServer({ ...SERVER_CONFIG, transport, subscriptionHub, connectionID }),
    ...overrides,
  })
}

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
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

function discoverRequest(id: string | number = 1): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      ...mcpHeaders('server/discover'),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'server/discover',
      params: { _meta: META },
    }),
  })
}

type SSEFrame = { id?: string; data: string }

function createSSEFrameReader(response: Response): { next: () => Promise<SSEFrame | undefined> } {
  const body = response.body
  if (body == null) {
    throw new Error('Response has no readable body')
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  async function next(): Promise<SSEFrame | undefined> {
    for (;;) {
      const separatorIndex = buffer.indexOf('\n\n')
      if (separatorIndex !== -1) {
        const block = buffer.slice(0, separatorIndex)
        buffer = buffer.slice(separatorIndex + 2)
        let id: string | undefined
        let data = ''
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) {
            id = line.slice(4)
          } else if (line.startsWith('data: ')) {
            data = line.slice(6)
          }
        }
        return { id, data }
      }
      const { value, done } = await reader.read()
      if (done) {
        return undefined
      }
      buffer += decoder.decode(value, { stream: true })
    }
  }

  return { next }
}

function raceTimeout(
  promise: Promise<SSEFrame | undefined>,
  ms: number,
): Promise<SSEFrame | undefined | 'timeout'> {
  return Promise.race([
    promise,
    new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms)),
  ])
}

async function readSSEData(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await response.text()
  const out: Array<Record<string, unknown>> = []
  for (const block of text.split('\n\n')) {
    for (const line of block.split('\n')) {
      if (line.startsWith('data: ')) {
        const payload = line.slice(6)
        if (payload.trim() !== '') {
          out.push(JSON.parse(payload) as Record<string, unknown>)
        }
      }
    }
  }
  return out
}

describe('subscriptions/listen routing', () => {
  test('streams only task IDs accepted for the verified HTTP identity', async () => {
    const tasks = createTaskManager()
    const hub = createSubscriptionHub({ events: new EventEmitter<ServerEvents>(), tasks })
    const auth = { issuer: 'issuer', subject: 'alice', scopes: ['read'] }
    const other = { issuer: 'issuer', subject: 'bob', scopes: ['read'] }
    const gate = Promise.withResolvers<void>()
    const otherGate = Promise.withResolvers<void>()
    const otherSettled = Promise.withResolvers<void>()
    const taskTool = SERVER_CONFIG.tools?.echo
    if (taskTool === undefined) throw new Error('Missing test tool')
    const work = async (handle: TaskHandle) => {
      await gate.promise
      await handle.setStatus('ready')
      return { content: [{ type: 'text' as const, text: 'done' }] }
    }
    const owned = await tasks.create({
      toolName: 'echo',
      tool: taskTool,
      clientCapabilities: {},
      owner: auth,
      work,
    })
    const unowned = await tasks.create({
      toolName: 'echo',
      tool: taskTool,
      clientCapabilities: {},
      owner: other,
      work: async (handle) => {
        await otherGate.promise
        await handle.setStatus('private')
        otherSettled.resolve()
        return { content: [{ type: 'text' as const, text: 'private' }] }
      },
    })
    const handler = createHandler({
      subscriptionHub: hub,
      tasks,
      createServer: ({
        transport,
        subscriptionHub,
        connectionID,
        auth: verified,
        tasks: borrowed,
      }) =>
        new ContextServer({
          ...SERVER_CONFIG,
          transport,
          subscriptionHub,
          connectionID,
          auth: verified,
          tasks: borrowed,
        }),
    })
    const request = listenRequest(1, { taskIds: [owned.taskId, unowned.taskId, 'missing'] })
    const body = JSON.parse(await request.text()) as { params: { _meta: typeof META } }
    body.params._meta['io.modelcontextprotocol/clientCapabilities'] = {
      extensions: { [TASKS_EXTENSION]: {} },
    }
    const response = await handler.handleRequest(
      new Request(request, { body: JSON.stringify(body) }),
      {
        auth,
      },
    )
    const frames = createSSEFrameReader(response)
    await frames.next()
    const ack = JSON.parse((await frames.next())?.data ?? '') as {
      params: { notifications: { taskIds: Array<string> } }
    }
    expect(ack.params.notifications.taskIds).toEqual([owned.taskId])
    await new Promise((resolve) => setTimeout(resolve, 0))
    otherGate.resolve()
    await otherSettled.promise
    gate.resolve()
    const status = JSON.parse((await frames.next())?.data ?? '') as {
      method: string
      params: { taskId: string; statusMessage: string }
    }
    expect(status.method).toBe('notifications/tasks')
    expect(status.params).toMatchObject({ taskId: owned.taskId, statusMessage: 'ready' })
    await handler.dispose()
    await hub.dispose()
    await tasks.dispose()
  })

  test('threads auth and the caller-owned task manager to the listen server', async () => {
    const { hub } = createStubDurableHub()
    const tasks = createTaskManager()
    const received: Array<unknown> = []
    const handler = createHandler({
      subscriptionHub: hub,
      tasks,
      createServer: ({ transport, subscriptionHub, connectionID, auth, tasks: borrowed }) => {
        received.push({ auth, tasks: borrowed })
        return new ContextServer({
          ...SERVER_CONFIG,
          transport,
          subscriptionHub,
          connectionID,
          tasks: borrowed,
          auth,
        })
      },
    })
    const auth = { issuer: 'https://issuer.example', subject: 'alice', scopes: ['read'] }
    const response = await handler.handleRequest(listenRequest(1), { auth })
    expect(response.status).toBe(200)
    expect(received).toEqual([{ auth, tasks }])
    await handler.dispose()
    await hub.dispose()
    await tasks.dispose()
  })

  test('routes to runSubscriptionExchange when a hub is configured (held-open ack stream)', async () => {
    const { hub } = createStubDurableHub()
    const handler = createHandler({ subscriptionHub: hub })

    const response = await handler.handleRequest(listenRequest(1, { resourceSubscriptions: [] }))
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('text/event-stream')

    const frames = createSSEFrameReader(response)
    const priming = await frames.next()
    expect(priming?.data).toBe('')

    const ackFrame = await frames.next()
    const ack = JSON.parse((ackFrame as SSEFrame).data) as Record<string, unknown>
    expect(ack.method).toBe('notifications/subscriptions/acknowledged')

    const result = await raceTimeout(frames.next(), 100)
    expect(result).toBe('timeout')

    await handler.dispose()
    await hub.dispose()
  })

  test('returns METHOD_NOT_FOUND when no hub is configured', async () => {
    const handler = createHandler()

    const response = await handler.handleRequest(listenRequest(1))
    const data = await readSSEData(response)
    const errorFrame = data.find((m) => m.error != null)
    expect(errorFrame).toBeDefined()
    const error = errorFrame?.error as { code?: number } | undefined
    expect(error?.code).toBe(METHOD_NOT_FOUND)

    await handler.dispose()
  })
})

describe('handler.dispose() awaits in-flight listen disposal', () => {
  test('resolves only after the per-POST listen server has flushed and disposed (bounded)', async () => {
    const { hub } = createStubDurableHub()
    let capturedServer: ContextServer | undefined
    let serverDisposed = false

    const handler = createHTTPHandler({
      subscriptionHub: hub,
      createServer: ({ transport, subscriptionHub, connectionID }) => {
        const server = new ContextServer({
          ...SERVER_CONFIG,
          transport,
          subscriptionHub,
          connectionID,
        })
        capturedServer = server
        void server.disposed.then(() => {
          serverDisposed = true
        })
        return server
      },
    })

    const response = await handler.handleRequest(listenRequest(1))
    const frames = createSSEFrameReader(response)
    await frames.next()
    await frames.next()
    expect(capturedServer).toBeDefined()

    await new Promise((resolve) => setTimeout(resolve, 0))

    await hub.endAllGracefully()
    const terminalFrame = await frames.next()
    const terminal = JSON.parse((terminalFrame as SSEFrame).data) as {
      id?: unknown
      result?: unknown
    }
    expect(terminal.id).toBe(1)
    expect(terminal.result).toBeDefined()

    const disposePromise = handler.dispose()
    expect(typeof (disposePromise as Promise<void>).then).toBe('function')
    await disposePromise

    expect(serverDisposed).toBe(true)

    await hub.dispose()
  })
})

describe('subscriptions/listen writer-failure teardown', () => {
  test('backpressure on a stalled subscriber disposes the borrower server and closes its stream', async () => {
    const emitter = new EventEmitter<ServerEvents>()
    const hub = createSubscriptionHub({ events: emitter })
    let capturedServer: ContextServer | undefined

    const handler = createHTTPHandler({
      subscriptionHub: hub,
      createServer: ({ transport, subscriptionHub, connectionID }) => {
        const server = new ContextServer({
          ...SERVER_CONFIG,
          transport,
          subscriptionHub,
          connectionID,
        })
        capturedServer = server
        return server
      },
    })

    const response = await handler.handleRequest(
      listenRequest(1, { resourceSubscriptions: ['file:///x'] }),
    )
    expect(response.status).toBe(200)
    const frames = createSSEFrameReader(response)
    await frames.next()
    await frames.next()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(capturedServer).toBeDefined()

    for (let i = 0; i < 600; i++) {
      void emitter.emit('resourceUpdated', { uri: 'file:///x' })
    }

    await capturedServer?.disposed

    await handler.dispose()
    await hub.dispose()
  })
})

describe('subscriptions/listen concurrency cap', () => {
  test('refuses a listen past maxSubscriptionExchanges with 503 + Retry-After', async () => {
    const { hub } = createStubDurableHub()
    const handler = createHandler({ subscriptionHub: hub, maxSubscriptionExchanges: 1 })

    const first = await handler.handleRequest(listenRequest(1))
    expect(first.status).toBe(200)
    const frames = createSSEFrameReader(first)
    await frames.next()
    await frames.next()

    const second = await handler.handleRequest(listenRequest(2))
    expect(second.status).toBe(503)
    expect(second.headers.get('Retry-After')).toBe('1')

    await handler.dispose()
    await hub.dispose()
  })
})

describe('stateless server/discover capability reporting', () => {
  test('reports resources.subscribe when a hub is configured', async () => {
    const { hub } = createStubDurableHub()
    const handler = createHandler({ subscriptionHub: hub })

    const response = await handler.handleRequest(discoverRequest())
    const data = await readSSEData(response)
    const result = data.find((m) => m.result != null)?.result as
      | { capabilities?: { resources?: { subscribe?: boolean } } }
      | undefined
    expect(result?.capabilities?.resources?.subscribe).toBe(true)

    await handler.dispose()
    await hub.dispose()
  })

  test('omits resources.subscribe when no hub is configured', async () => {
    const handler = createHandler()

    const response = await handler.handleRequest(discoverRequest())
    const data = await readSSEData(response)
    const result = data.find((m) => m.result != null)?.result as
      | { capabilities?: { resources?: { subscribe?: boolean } } }
      | undefined
    expect(result?.capabilities?.resources).toBeDefined()
    expect(result?.capabilities?.resources?.subscribe).toBeUndefined()

    await handler.dispose()
  })
})
