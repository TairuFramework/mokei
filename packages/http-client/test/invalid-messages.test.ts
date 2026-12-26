import { type ClientTransport, ContextClient, transportFailureOf } from '@mokei/context-client'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { type FetchMiddleware, HTTPTransport } from '../src/transport.js'

type Sent = { id?: number; method: string }

const results: Record<string, unknown> = {
  initialize: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    serverInfo: { name: 'test-server', version: '1.0' },
  },
  'prompts/list': { prompts: [] },
}

const invalid = 'Invalid message in response'

function setup(answer: (sent: Sent) => BodyInit, contentType = 'application/json') {
  const fetchMiddleware: FetchMiddleware = () => async (_url, init) => {
    if (init?.method !== 'POST') return new Response(null, { status: 405 })
    const message = JSON.parse(String(init.body)) as Sent
    if (message.id == null) return new Response(null, { status: 202 })
    const result = results[message.method]
    if (result != null) return Response.json({ jsonrpc: '2.0', id: message.id, result })
    return new Response(answer(message), { headers: { 'Content-Type': contentType } })
  }
  const transport = new HTTPTransport({
    url: 'https://example.test/mcp',
    fetchMiddleware,
    runtime: createRuntime(),
  })
  const client = new ContextClient({
    transport: transport as ClientTransport,
    protocolVersion: '2025-11-25',
  })
  return { client, transport }
}

test.each([
  ['null', () => 'null'],
  ['text', () => '"private"'],
  ['a list', ({ id }: Sent) => JSON.stringify([{ jsonrpc: '2.0', id, result: {} }])],
  ['an object without an ID', () => '{"private":1}'],
  ['a reply to another request', () => '{"jsonrpc":"2.0","id":9999,"result":{}}'],
])('an answer that is %s fails its request only', async (_label, answer) => {
  const { client, transport } = setup(answer)
  const error = await client.request('resources/list', {}).catch((cause: unknown) => cause)
  expect(error).toMatchObject({ message: invalid })
  expect(transportFailureOf(error)).toBeUndefined()
  await expect(client.request('prompts/list', {})).resolves.toEqual({ prompts: [] })
  await transport.dispose()
})

test.each([
  ['application/json', (text: string) => text],
  ['text/event-stream', (text: string) => `data: ${text}\n\n`],
])('a tool list with invalid entries in %s settles its request', async (contentType, encode) => {
  const schema = `${'{"properties":{"a":'.repeat(20_000)}{}${'}}'.repeat(20_000)}`
  const tools = `[null, 5, {"name":{"toString":5},"inputSchema":${schema}}]`
  const { client, transport } = setup(
    ({ id }) => encode(`{"jsonrpc":"2.0","id":${id},"result":{"tools":${tools}}}`),
    contentType,
  )
  await expect(client.request('tools/list', {})).rejects.toThrow(invalid)
  await expect(client.request('prompts/list', {})).resolves.toEqual({ prompts: [] })
  await transport.dispose()
})

test('a page with status 200 fails its request', async () => {
  const { client, transport } = setup(() => '<p>private</p>', 'text/html')
  await expect(client.request('resources/list', {})).rejects.toThrow('No message in response')
  await transport.dispose()
})

test('a stream skips events that are not messages and ends its request when it closes', async () => {
  const { client, transport } = setup(() => {
    return ['null', '"private"', '[]', '{"id":{}}', 'private'].map((d) => `data: ${d}\n\n`).join('')
  }, 'text/event-stream')
  await expect(client.request('resources/list', {})).rejects.toThrow(invalid)
  await expect(client.request('prompts/list', {})).resolves.toEqual({ prompts: [] })
  await transport.dispose()
})

test.each([
  ['an error without an ID', '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"x"}}'],
  ['a reply to an unknown request', '{"jsonrpc":"2.0","id":9999,"result":{}}'],
])('a stream that holds only %s fails its request', async (_label, message) => {
  const { client, transport } = setup(() => `id: 1\ndata: ${message}\n\n`, 'text/event-stream')
  await expect(client.request('resources/list', {})).rejects.toThrow(invalid)
  await expect(client.request('prompts/list', {})).resolves.toEqual({ prompts: [] })
  await transport.dispose()
})

test('a request goes on when its stream closes after the reply to another one', async () => {
  const events = new Map<string, ReadableStreamDefaultController<Uint8Array>>()
  const openStream = (key: string) => {
    const body = new ReadableStream<Uint8Array>({ start: (c) => void events.set(key, c) })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const send = (key: string, id: number) => {
    const message = JSON.stringify({ jsonrpc: '2.0', id, result: { answered: id } })
    events.get(key)?.enqueue(new TextEncoder().encode(`id: ${id}\ndata: ${message}\n\n`))
  }
  const fetchMiddleware: FetchMiddleware = () => async (_url, init) => {
    if (init?.method === 'GET') return openStream('GET')
    if (init?.method !== 'POST') return new Response(null, { status: 200 })
    const { id, method } = JSON.parse(String(init.body)) as Sent
    if (method === 'initialize') {
      const headers = { 'Mcp-Session-Id': 'session' }
      return Response.json({ jsonrpc: '2.0', id, result: results.initialize }, { headers })
    }
    return id == null ? new Response(null, { status: 202 }) : openStream(String(id))
  }
  const transport = new HTTPTransport({
    url: 'https://example.test/mcp',
    fetchMiddleware,
    runtime: createRuntime(),
  })
  const write = (message: object) => transport.write({ jsonrpc: '2.0', ...message } as never)
  await write({ id: 1, method: 'initialize' })
  await transport.read()
  await write({ method: 'notifications/initialized' })
  await write({ id: 2, method: 'resources/list' })
  await write({ id: 3, method: 'prompts/list' })

  send('2', 3)
  events.get('2')?.close()
  expect((await transport.read()).value).toMatchObject({ id: 3, result: { answered: 3 } })
  await new Promise((resolve) => setTimeout(resolve, 10))
  send('GET', 2)
  expect((await transport.read()).value).toMatchObject({ id: 2, result: { answered: 2 } })
  await transport.dispose()
})

test('a connection lost while the answer is read is a network failure', async () => {
  const { client, transport } = setup(() => {
    return new ReadableStream({
      start: (controller) => controller.error(new TypeError('terminated')),
    })
  })
  const failed = vi.fn()
  transport.connectionEvents.on('connection', failed)
  const error = await client.request('resources/list', {}).catch((cause: unknown) => cause)
  expect(transportFailureOf(error)).toEqual({ kind: 'network' })
  expect(failed).toHaveBeenCalledTimes(1)
  await transport.dispose()
})
