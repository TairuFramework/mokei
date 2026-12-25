import { getMokeiLogger } from '@mokei/logger'
import type {
  AggregatedMessage,
  MessagePart,
  ModelProvider,
  ProviderTypes,
  ServerMessage,
  StreamChatRequest,
} from '@mokei/model-provider'
import { ProviderError } from '@mokei/model-provider'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { Session } from '../src/session.js'

type Part = MessagePart<unknown, unknown>

function createProvider(params: { failures?: number } = {}): ModelProvider<ProviderTypes> {
  let failures = params.failures ?? 0
  const respond = async (): Promise<ReadableStream<Part>> => {
    if (failures > 0) {
      failures -= 1
      throw new ProviderError({
        message: 'Overloaded',
        kind: 'overloaded',
        provider: 'mock',
        retryAfterMs: 0,
      })
    }
    return new ReadableStream<Part>({
      start(controller) {
        controller.enqueue({ type: 'text-delta', text: 'hello', raw: {} })
        controller.enqueue({ type: 'done', reason: 'stop', inputTokens: 1, outputTokens: 1 })
        controller.close()
      },
    })
  }
  return {
    listModels: async () => [],
    embed: async () => ({ embeddings: [] }),
    streamChat: () => {
      return Object.assign(respond(), new AbortController()) as StreamChatRequest<unknown, unknown>
    },
    toolFromMCP: (tool: unknown) => tool,
    aggregateMessage(parts: Array<ServerMessage<unknown, unknown>>): AggregatedMessage<unknown> {
      return {
        source: 'aggregated',
        role: 'assistant',
        text: parts.map((part) => part.text ?? '').join(''),
        toolCalls: [],
        inputTokens: 1,
        outputTokens: 1,
      }
    },
  }
}

describe('Session event listeners that fail', () => {
  const failure = new TypeError('listener failed')
  const fail = () => {
    throw failure
  }
  const chatParams = { provider: 'mock', model: 'm', messages: [] }

  const messagePart = { event: 'message-part', name: 'TypeError' }
  const logged: Array<unknown> = []

  beforeEach(() => {
    logged.length = 0
    vi.spyOn(getMokeiLogger('session'), 'warn').mockImplementation((...args: Array<unknown>) => {
      logged.push(args[1])
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('chat() completes and reports each message-part failure', async () => {
    const session = new Session({ providers: { mock: createProvider() } })
    session.events.on('message-part', fail)

    await expect(session.chat(chatParams)).resolves.toMatchObject({ text: 'hello' })

    await vi.waitFor(() => expect(logged).toEqual([messagePart, messagePart]))
    await session.dispose()
  })

  test('streamChatTurn() completes and reports each message-part failure', async () => {
    const session = new Session({ providers: { mock: createProvider() } })
    session.events.on('message-part', fail)

    const types: Array<string> = []
    for await (const part of session.streamChatTurn(chatParams)) types.push(part.type)

    expect(types).toEqual(['text-delta', 'done'])
    await vi.waitFor(() => expect(logged).toEqual([messagePart, messagePart]))
    await session.dispose()
  })

  test('a provider-retry failure does not stop the retry', async () => {
    const session = new Session({
      providers: { mock: createProvider({ failures: 1 }) },
      retry: { baseDelayMs: 0 },
    })
    session.events.on('provider-retry', fail)

    await expect(session.chat(chatParams)).resolves.toMatchObject({ text: 'hello' })

    await vi.waitFor(() => expect(logged).toEqual([{ event: 'provider-retry', name: 'TypeError' }]))
    await session.dispose()
  })

  test('context-added and context-removed failures leave the operation successful', async () => {
    const session = new Session()
    const removalFailure = new RangeError('removal listener failed')
    vi.spyOn(session.contextHost, 'addHTTPContext').mockResolvedValue({} as never)
    vi.spyOn(session.contextHost, 'setup').mockResolvedValue([])
    vi.spyOn(session.contextHost, 'getContextKeys').mockReturnValue(['remote'])
    vi.spyOn(session.contextHost, 'remove').mockResolvedValue()
    session.events.on('context-added', fail)
    session.events.on('context-removed', async () => {
      throw removalFailure
    })

    await expect(
      session.addHTTPContext({
        key: 'remote',
        url: 'https://mcp.example.com/mcp',
        protocolVersion: 'auto',
      }),
    ).resolves.toEqual([])
    await expect(session.removeContext('remote')).resolves.toBe(true)

    await vi.waitFor(() => {
      expect(logged).toEqual([
        { event: 'context-added', name: 'TypeError' },
        { event: 'context-removed', name: 'RangeError' },
      ])
    })
    await session.dispose()
  })
})
