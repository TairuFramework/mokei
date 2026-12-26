import { describe, expect, test } from 'vitest'

import { OllamaClient } from '../src/client.js'
import { OllamaProvider } from '../src/provider.js'

const messages = [{ source: 'client' as const, role: 'user' as const, text: 'hi' }]

function createClient(body: string) {
  return new OllamaClient({ fetch: async () => new Response(body) })
}

function lines(...items: Array<unknown>): string {
  return items.map((item) => `${typeof item === 'string' ? item : JSON.stringify(item)}\n`).join('')
}

async function collect(body: string) {
  const provider = new OllamaProvider({ client: createClient(body) })
  const parts = []
  for await (const part of await provider.streamChat({ model: 'm', messages })) parts.push(part)
  return parts
}

const said = (content: unknown) => ({ model: 'm', message: { role: 'assistant', content } })
const done = { model: 'm', done: true, done_reason: 'stop', eval_count: 2 }

const invalidAnswer = {
  name: 'ProviderError',
  message: 'ollama sent an invalid answer',
  kind: 'unknown',
  provider: 'ollama',
  retryable: false,
}

describe('Ollama streams', () => {
  test('missing and null fields are accepted', async () => {
    const parts = await collect(
      lines(
        said('Hi'),
        { model: 'm', message: { content: null, tool_calls: [{ function: { name: 'now' } }] } },
        done,
      ),
    )
    expect(parts).toMatchObject([
      { type: 'text-delta', text: 'Hi' },
      { type: 'tool-call', toolCalls: [{ name: 'now', arguments: '{}' }] },
      { type: 'done', reason: 'stop', inputTokens: 0, outputTokens: 2 },
    ])
  })

  test.each([
    ['whose text is a number', JSON.stringify(said(5))],
    ['that was cut', '{"model":"m","message":{"content":"b}}'],
  ])('a line %s fails the stream instead of leaving a gap', async (_label, line) => {
    await expect(collect(lines(said('a'), line, said('c'), done))).rejects.toMatchObject(
      invalidAnswer,
    )
  })

  test('generate passes error lines on and refuses lines without a response', async () => {
    const read = async (item: unknown) => {
      const items = []
      const params = { model: 'm', prompt: 'x', stream: true } as const
      for await (const part of await createClient(lines(item)).generate(params)) items.push(part)
      return items
    }
    expect(await read({ error: 'runner stopped' })).toEqual([{ error: 'runner stopped' }])
    await expect(read({ model: 'm', response: null })).rejects.toMatchObject(invalidAnswer)
  })
})

describe('Ollama answers', () => {
  test('a null list of models is empty', async () => {
    expect(await createClient('{"models":null}').listModels()).toEqual([])
  })

  test.each([
    ['is not JSON', '<html></html>'],
    ['has another shape', JSON.stringify({ models: [{}], embeddings: [null], message: null })],
  ])('an answer that %s is refused', async (_label, body) => {
    const client = createClient(body)
    await expect(client.listModels()).rejects.toMatchObject(invalidAnswer)
    await expect(client.embed({ model: 'm', input: 'x' })).rejects.toMatchObject(invalidAnswer)
    await expect(client.generate({ model: 'm', prompt: 'x' })).rejects.toMatchObject(invalidAnswer)
    await expect(client.chat({ model: 'm', messages: [] })).rejects.toMatchObject(invalidAnswer)
  })
})

describe('the end of an Ollama stream', () => {
  test('a last line without a line break is read', async () => {
    const parts = await collect(lines(said('a')) + JSON.stringify(done))
    expect(parts.at(-1)).toMatchObject({ type: 'done', reason: 'stop' })
  })

  test('a cut last line fails the stream', async () => {
    await expect(collect(`${lines(said('a'))}{"model":"m","mess`)).rejects.toMatchObject(
      invalidAnswer,
    )
  })
})
