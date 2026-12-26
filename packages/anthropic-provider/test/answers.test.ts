import { describe, expect, test } from 'vitest'

import { AnthropicClient } from '../src/client.js'
import { AnthropicProvider } from '../src/provider.js'

const user = { source: 'client' as const, role: 'user' as const, text: 'hi' }

function createProvider(body: string, requests: Array<unknown> = []) {
  const client = new AnthropicClient({
    baseURL: 'http://127.0.0.1:1/v1',
    fetch: async (input, init) => {
      const request = new Request(input, init)
      if (request.method === 'POST') requests.push(await request.json())
      return new Response(body)
    },
  })
  return new AnthropicProvider({ client })
}

function sse(...events: Array<unknown>): string {
  return events
    .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('')
}

async function collect(body: string) {
  const parts = []
  const stream = await createProvider(body).streamChat({ model: 'm', messages: [user] })
  for await (const part of stream) parts.push(part)
  return parts
}

const text = (value: unknown) => ({
  type: 'content_block_delta',
  index: 0,
  delta: { type: 'text_delta', text: value },
})
const end = {
  type: 'message_delta',
  delta: { stop_reason: 'end_turn' },
  usage: { output_tokens: 5 },
}

const invalidAnswer = {
  name: 'ProviderError',
  message: 'anthropic sent an invalid answer',
  kind: 'unknown',
  provider: 'anthropic',
  retryable: false,
}

describe('Anthropic streams', () => {
  test('unknown events and missing usage are accepted', async () => {
    const parts = await collect(
      sse(
        { type: 'message_start', message: { id: 'msg_1', model: 'm', usage: null } },
        { type: 'a_new_event', delta: 5 },
        { type: 'content_block_start', index: 0, content_block: { type: 'a_new_block' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta' } },
        text('Hi'),
        '[DONE]',
        { type: 'message_delta', delta: { stop_reason: 'a_new_reason' } },
        { type: 'message_stop' },
      ),
    )
    expect(parts).toMatchObject([
      { type: 'text-delta', text: 'Hi' },
      { type: 'done', reason: 'a_new_reason', inputTokens: 0, outputTokens: 0 },
    ])
  })

  test.each([
    ['a text delta without text', JSON.stringify(text(null))],
    [
      'a tool call without a name',
      JSON.stringify({ type: 'content_block_start', content_block: { type: 'tool_use', id: 't' } }),
    ],
    ['a cut event', '{"type":"content_block_delta","delta":{"type":"text_'],
  ])('%s fails the stream instead of leaving a gap', async (_label, event) => {
    await expect(collect(sse(text('a'), event, text('c'), end))).rejects.toMatchObject(
      invalidAnswer,
    )
  })

  test('a last event without a blank line after it is read', async () => {
    const parts = await collect(
      `${sse(text('a'))}event: message_delta\ndata: ${JSON.stringify(end)}`,
    )
    expect(parts).toMatchObject([{ text: 'a' }, { type: 'done', reason: 'end_turn' }])
  })

  test.each(['data: {"type":"content_block_delta","del', 'event: content_block_delta\n', 'ev'])(
    'a body that ends with %j fails the stream',
    async (ending) => {
      await expect(collect(sse(text('a')) + ending)).rejects.toMatchObject(invalidAnswer)
    },
  )

  test('an error event without details becomes an error part', async () => {
    const parts = await collect(sse({ type: 'error', error: null }))
    expect(parts).toMatchObject([{ type: 'error', error: { message: 'error: unknown error' } }])
  })
})

test.each(['{bad json', '["a"]', 'null'])(
  'tool arguments %s of an earlier turn do not stop the next one',
  async (args) => {
    const requests: Array<unknown> = []
    const provider = createProvider(sse(end), requests)
    await provider.streamChat({
      model: 'm',
      messages: [
        user,
        {
          source: 'aggregated',
          role: 'assistant',
          text: '',
          toolCalls: [
            { id: 't1', name: 'find', arguments: args, raw: { id: 't1', name: 'find', input: {} } },
          ],
          inputTokens: 0,
          outputTokens: 0,
        },
        {
          source: 'client',
          role: 'tool',
          toolCallID: 't1',
          toolCallName: 'find',
          text: '{"error":"Tool call arguments must be a JSON object"}',
        },
      ],
    })
    expect((requests as [{ messages: Array<unknown> }])[0].messages[1]).toEqual({
      role: 'assistant',
      content: [{ type: 'tool_use', id: 't1', name: 'find', input: {} }],
    })
  },
)

describe('Anthropic model lists', () => {
  test('a page without paging fields is the last one', async () => {
    const models = await createProvider(
      JSON.stringify({ data: [{ id: 'a' }], has_more: true, last_id: null }),
    ).listModels()
    expect(models.map((model) => model.id)).toEqual(['a'])
  })

  test.each([
    ['is not JSON', '<html></html>'],
    ['has a model without an ID', JSON.stringify({ data: [{ name: 'a' }] })],
  ])('an answer that %s is refused', async (_label, body) => {
    await expect(createProvider(body).listModels()).rejects.toMatchObject(invalidAnswer)
  })
})
