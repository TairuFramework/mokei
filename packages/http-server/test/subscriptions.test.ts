import type { ClientMessage } from '@mokei/context-protocol'
import { ContextServer, createSubscriptionHub, type ServerEvents } from '@mokei/context-server'
import { EventEmitter } from '@sozai/event'
import { describe, expect, test } from 'vitest'

import { runSubscriptionExchange, type SubscriptionExchangeParams } from '../src/subscriptions.js'

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
}

function listenMessage(id: string | number, filter: Record<string, unknown>): ClientMessage {
  return {
    jsonrpc: '2.0',
    id,
    method: 'subscriptions/listen',
    params: { notifications: filter, _meta: META },
  } as unknown as ClientMessage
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

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function createStubDurableHub() {
  const emitter = new EventEmitter<ServerEvents>()
  const hub = createSubscriptionHub({ events: emitter })
  return { hub, emitResourceUpdated: (uri: string) => emitter.emit('resourceUpdated', { uri }) }
}

function runExchange(overrides: Partial<SubscriptionExchangeParams> & { message: ClientMessage }) {
  const { hub } = createStubDurableHub()
  return runSubscriptionExchange({
    requestID: null,
    createServer: ({ transport, subscriptionHub, connectionID }) =>
      new ContextServer({
        name: 'subscription-test-server',
        version: '1.0.0',
        protocolVersions: ['2026-07-28'],
        transport,
        subscriptionHub,
        connectionID,
      }),
    subscriptionHub: hub,
    replayBufferSize: 16,
    ...overrides,
  })
}

describe('runSubscriptionExchange', () => {
  test('the SSE response opens with the priming event then the ack, and stays open', async () => {
    const { hub, emitResourceUpdated } = createStubDurableHub()
    const filter = { resourceSubscriptions: ['file:///a'] }

    const response = await runSubscriptionExchange({
      message: listenMessage(1, filter),
      requestID: 1,
      createServer: ({ transport, subscriptionHub, connectionID }) =>
        new ContextServer({
          name: 'subscription-test-server',
          version: '1.0.0',
          protocolVersions: ['2026-07-28'],
          transport,
          subscriptionHub,
          connectionID,
        }),
      subscriptionHub: hub,
      replayBufferSize: 16,
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toContain('text/event-stream')

    const frames = createSSEFrameReader(response)

    const priming = await frames.next()
    expect(priming?.data).toBe('')

    const ackFrame = await frames.next()
    expect(ackFrame).toBeDefined()
    const ack = JSON.parse((ackFrame as SSEFrame).data) as Record<string, unknown>
    expect(ack.method).toBe('notifications/subscriptions/acknowledged')
    expect((ack as { id?: unknown }).id).toBeUndefined()

    await settle()
    await emitResourceUpdated('file:///a')

    const updateFrame = await frames.next()
    expect(updateFrame).toBeDefined()
    const update = JSON.parse((updateFrame as SSEFrame).data) as Record<string, unknown>
    expect(update.method).toBe('notifications/resources/updated')

    const result = await raceTimeout(frames.next(), 100)
    expect(result).toBe('timeout')

    await hub.dispose()
  })

  test('closes the stream once the held terminal is written', async () => {
    const { hub } = createStubDurableHub()

    const response = await runSubscriptionExchange({
      message: listenMessage(1, {}),
      requestID: 1,
      createServer: ({ transport, subscriptionHub, connectionID }) =>
        new ContextServer({
          name: 'subscription-test-server',
          version: '1.0.0',
          protocolVersions: ['2026-07-28'],
          transport,
          subscriptionHub,
          connectionID,
        }),
      subscriptionHub: hub,
      replayBufferSize: 16,
    })

    const frames = createSSEFrameReader(response)
    await frames.next()
    await frames.next()

    await settle()
    await hub.endAllGracefully()

    const terminalFrame = await frames.next()
    expect(terminalFrame).toBeDefined()
    const terminal = JSON.parse((terminalFrame as SSEFrame).data) as {
      id?: unknown
      result?: unknown
    }
    expect(terminal.id).toBe(1)
    expect(terminal.result).toBeDefined()

    const next = await raceTimeout(frames.next(), 500)
    expect(next).toBeUndefined()

    await hub.dispose()
  })

  test('mints a fresh connectionID per exchange via runtime.getRandomID()', async () => {
    const connectionIDs: Array<string> = []
    const runtime = { getRandomID: () => `fixed-${connectionIDs.length}` }

    const response = await runExchange({
      message: listenMessage(1, {}),
      requestID: 1,
      runtime,
      createServer: ({ transport, subscriptionHub, connectionID }) => {
        connectionIDs.push(connectionID)
        return new ContextServer({
          name: 'subscription-test-server',
          version: '1.0.0',
          protocolVersions: ['2026-07-28'],
          transport,
          subscriptionHub,
          connectionID,
        })
      },
    })

    expect(response.status).toBe(200)
    expect(connectionIDs).toEqual(['fixed-0'])
  })

  test('an already-aborted signal short-circuits before a server is built', async () => {
    let serversCreated = 0
    const abort = new AbortController()
    abort.abort()

    const response = await runExchange({
      message: listenMessage(1, {}),
      requestID: 1,
      signal: abort.signal,
      createServer: ({ transport, subscriptionHub, connectionID }) => {
        serversCreated++
        return new ContextServer({
          name: 'subscription-test-server',
          version: '1.0.0',
          protocolVersions: ['2026-07-28'],
          transport,
          subscriptionHub,
          connectionID,
        })
      },
    })

    expect(response.status).toBe(499)
    expect(serversCreated).toBe(0)
  })

  test('a client abort tears the exchange down', async () => {
    const abort = new AbortController()
    let disposed: Promise<void> | undefined

    const responsePromise = runExchange({
      message: listenMessage(1, {}),
      requestID: 1,
      signal: abort.signal,
      createServer: ({ transport, subscriptionHub, connectionID }) => {
        const server = new ContextServer({
          name: 'subscription-test-server',
          version: '1.0.0',
          protocolVersions: ['2026-07-28'],
          transport,
          subscriptionHub,
          connectionID,
        })
        disposed = server.disposed
        return server
      },
    })

    const response = await responsePromise
    expect(response.status).toBe(200)
    const frames = createSSEFrameReader(response)
    await frames.next()
    await frames.next()

    abort.abort()
    await disposed
  })
})
