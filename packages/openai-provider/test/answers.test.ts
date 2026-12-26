import { describe, expect, test } from 'vitest'

import { OpenAIClient } from '../src/client.js'
import { OpenAIProvider } from '../src/provider.js'

const messages = [{ source: 'client' as const, role: 'user' as const, text: 'hi' }]

function createClient(body: BodyInit) {
  return new OpenAIClient({
    baseURL: 'http://127.0.0.1:1/v1',
    fetch: async () => new Response(body),
  })
}

function sse(...events: Array<unknown>): string {
  return events
    .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('')
}

async function collect(body: BodyInit) {
  const provider = new OpenAIProvider({ client: createClient(body) })
  const parts = []
  for await (const part of await provider.streamChat({ model: 'm', messages })) parts.push(part)
  return parts
}

const delta = (value: unknown, finish: string | null = null) => ({
  id: 'c1',
  model: 'm',
  choices: [{ index: 0, delta: value, finish_reason: finish }],
})

const invalidAnswer = {
  name: 'ProviderError',
  message: 'openai sent an invalid answer',
  kind: 'unknown',
  provider: 'openai',
  retryable: false,
}

describe('OpenAI streams', () => {
  test('null and missing fields of compatible servers are accepted', async () => {
    const parts = await collect(
      sse(
        { object: 'chat.completion.chunk', choices: null, usage: null },
        {
          id: null,
          model: null,
          choices: [{ delta: { role: 'assistant', content: null, tool_calls: null } }],
        },
        { choices: [{ delta: { content: 'Hi' }, finish_reason: null, logprobs: null }] },
        'PROCESSING',
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'find' } }] } },
          ],
        },
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { name: null, arguments: '{}' } }] } },
          ],
        },
        { choices: [{ delta: null, finish_reason: 'a_new_reason' }] },
        {
          choices: [],
          usage: { prompt_tokens: 3, completion_tokens: null, prompt_tokens_details: null },
        },
        '[DONE]',
      ),
    )
    const provider = new OpenAIProvider({ client: createClient('') })
    const aggregated = provider.aggregateMessage(
      parts.map((part) => ({ source: 'server', role: 'assistant', ...part }) as never),
    )
    expect(aggregated.text).toBe('Hi')
    expect(aggregated.toolCalls).toMatchObject([{ id: 'call_1', name: 'find', arguments: '{}' }])
    expect(parts.at(-1)).toMatchObject({
      type: 'done',
      reason: 'a_new_reason',
      inputTokens: 3,
      outputTokens: 0,
    })
  })

  test('tool arguments that are an object become text', async () => {
    const call = { id: 'call_1', function: { name: 'find', arguments: { path: 'a' } } }
    const parts = await collect(sse(delta({ tool_calls: [call] }, 'tool_calls')))
    expect(parts[0]).toMatchObject({ toolCalls: [{ name: 'find', arguments: '{"path":"a"}' }] })
  })

  test.each(['', '\n', '\r\n'])(
    'a last event that ends with %j and no blank line is read',
    async (ending) => {
      const last = `data: ${JSON.stringify(delta({ content: 'b' }, 'length'))}${ending}`
      const parts = await collect(sse(delta({ content: 'a' })) + last)
      expect(parts).toMatchObject([
        { type: 'text-delta', text: 'a' },
        { type: 'text-delta', text: 'b' },
        { type: 'done', reason: 'length' },
      ])
    },
  )

  test.each(['data: {"choices":[{"del', 'data: ', 'da', 'event: message\n'])(
    'a body that ends with %j fails the stream',
    async (ending) => {
      await expect(collect(sse(delta({ content: 'a' })) + ending)).rejects.toMatchObject(
        invalidAnswer,
      )
    },
  )

  test.each([': keepalive', 'data: [DONE]', '\r\n'])(
    'a body that ends with %j is complete',
    async (ending) => {
      const parts = await collect(sse(delta({ content: 'a' })) + ending)
      expect(parts).toMatchObject([{ type: 'text-delta', text: 'a' }])
    },
  )

  test('a stream that arrives byte by byte with CRLF line ends is complete', async () => {
    const text = sse(delta({ content: 'a' }), delta({ content: 'b' }, 'stop'), '[DONE]')
    const bytes = new TextEncoder().encode(text.replaceAll('\n', '\r\n'))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    const parts = await collect(body)
    expect(parts.map((part) => part.type)).toEqual(['text-delta', 'text-delta', 'done'])
  })

  test('a chunk ID or model that is not text is ignored', async () => {
    const parts = await collect(sse({ ...delta({ content: 'a' }, 'stop'), id: 5, model: {} }))
    expect(parts).toMatchObject([{ text: 'a' }, { type: 'done', reason: 'stop' }])
    expect(parts[1]).toMatchObject({ responseID: undefined, responseModel: undefined })
  })

  test('content that is a list of parts is reported as unsupported', async () => {
    const content = [{ type: 'thinking', thinking: [{ type: 'text', text: 'hm' }] }]
    const parts = await collect(sse(delta({ content }), delta({ content: 'Hi' }, 'stop')))
    expect(parts.map((part) => part.type)).toEqual(['unsupported', 'text-delta', 'done'])
  })

  test.each([
    ['whose text is a number', JSON.stringify(delta({ content: 5, note: 'private' }))],
    ['that was cut', '{"choices":[{"delta":{"content":"private'],
  ])('an event %s fails the stream instead of leaving a gap', async (_label, event) => {
    const error = await collect(
      sse(delta({ content: 'a' }), event, delta({ content: 'c' }, 'stop'), '[DONE]'),
    ).catch((cause: unknown) => cause)
    expect(error).toMatchObject(invalidAnswer)
    expect(JSON.stringify((error as { cause: { data: unknown } }).cause.data)).not.toContain(
      'private',
    )
  })
})

describe('OpenAI answers', () => {
  test('an error with status 200 keeps the message of the service', async () => {
    const client = createClient('{"error":{"message":"No credits","code":402}}')
    const error = { name: 'ProviderError', message: 'openai error: No credits', code: '402' }
    await expect(client.listModels()).rejects.toMatchObject(error)
    await expect(client.embeddings({ model: 'm', input: 'x' })).rejects.toMatchObject(error)
    await expect(client.chat({ model: 'm', messages: [] })).rejects.toMatchObject(error)
  })

  test.each(['""', '{}', 'null'])('an empty error field %s is ignored', async (error) => {
    const client = createClient(`{"data":[{"id":"m"}],"error":${error}}`)
    expect(await client.listModels()).toEqual([{ id: 'm' }])
  })

  test('a list of models that is null is empty', async () => {
    expect(await createClient('{"object":"list","data":null}').listModels()).toEqual([])
  })

  test('a list of models needs only their IDs', async () => {
    const client = createClient(JSON.stringify({ data: [{ id: 'm', created: null }] }))
    expect(await client.listModels()).toEqual([{ id: 'm', created: null }])
  })

  test.each([
    ['is not JSON', '<html>private</html>'],
    ['has no list', JSON.stringify({ object: 'list' })],
    ['has items of another shape', JSON.stringify({ data: ['private'] })],
  ])('an answer that %s is refused', async (_label, body) => {
    await expect(createClient(body).listModels()).rejects.toMatchObject(invalidAnswer)
    await expect(createClient(body).embeddings({ model: 'm', input: 'x' })).rejects.toMatchObject(
      invalidAnswer,
    )
    await expect(createClient(body).chat({ model: 'm', messages: [] })).rejects.toMatchObject(
      invalidAnswer,
    )
  })

  test('embeddings are text only when base64 was requested', async () => {
    const body = JSON.stringify({ data: [{ index: 0, embedding: 'AACAPw==' }] })
    const params = { model: 'm', input: 'x' }
    await expect(createClient(body).embeddings(params)).rejects.toMatchObject(invalidAnswer)
    expect(
      await createClient(body).embeddings({ ...params, encoding_format: 'base64' }),
    ).toHaveLength(1)
  })

  test('a connection lost while the answer is read stays a connection error', async () => {
    const lost = () => {
      return new ReadableStream({
        start: (controller) => controller.error(new TypeError('terminated')),
      })
    }
    await expect(createClient(lost()).listModels()).rejects.toMatchObject({ kind: 'network' })
  })

  test('an abort while the answer is read stays an abort error', async () => {
    const controller = new AbortController()
    const request = createClient(new ReadableStream()).listModels({ signal: controller.signal })
    setTimeout(() => controller.abort(), 5)
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  })
})
