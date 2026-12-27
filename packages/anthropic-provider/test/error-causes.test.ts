import { inspect } from 'node:util'
import { ProviderError } from '@mokei/model-provider'
import { expect, test } from 'vitest'

import { AnthropicClient } from '../src/client.js'
import { streamEventError } from '../src/errors.js'

const base = 'https://example.com/v1'
const url = `${base}/messages`

function checkError(error: unknown) {
  expect(inspect(error, { depth: 20, showHidden: true })).not.toContain('sentinel-')
}

async function failure(fetch: typeof globalThis.fetch, baseURL = base) {
  const client = new AnthropicClient({ apiKey: 'sentinel-api-key', baseURL, fetch, timeout: 50 })
  const error = await client
    .messages({
      model: 'm',
      max_tokens: 10,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'sentinel-message' }] }],
      stream: true,
    })
    .catch((error: unknown) => error)
  checkError(error)
  return error
}

test.each([
  [401, 'auth'],
  [429, 'rate_limit'],
  [503, 'overloaded'],
] as const)('HTTP %i', async (status, kind) => {
  const error = await failure(async () => Response.json({ extra: 'sentinel-body' }, { status }))
  expect(error).toBeInstanceOf(ProviderError)
  expect(error).toMatchObject({ kind, status, cause: { name: 'HTTPError', status, url } })
})

test.each([base, `${base}?token=sentinel-query`])('network failure at %s', async (baseURL) => {
  const error = await failure(async () => {
    const cause = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    throw new TypeError('fetch failed', { cause })
  }, baseURL)
  expect(error).toBeInstanceOf(ProviderError)
  expect(error).toMatchObject({
    kind: 'network',
    status: undefined,
    cause: {
      name: 'NetworkError',
      url: baseURL === base ? url : base,
      cause: { cause: { code: 'ECONNREFUSED' } },
    },
  })
})

test('timeout', async () => {
  const error = await failure(() => new Promise(() => {}))
  expect(error).toBeInstanceOf(ProviderError)
  expect(error).toMatchObject({
    kind: 'timeout',
    status: undefined,
    cause: { name: 'TimeoutError', url },
  })
})

test('credentials in the base URL', async () => {
  const error = await failure(
    async () => new Response(),
    'https://user:sentinel-password@example.com/v1',
  )
  expect(error).toMatchObject({ name: 'TypeError' })
})

test('streamEventError drops the payload', () => {
  const payload = { type: 'busy', message: 'wait', extra: 'sentinel-body' }
  const error = streamEventError(payload)
  checkError(error)
  expect(error).toMatchObject({ code: 'busy', message: 'busy: wait', cause: undefined })
})

const params = { model: 'm', messages: [], stream: true as const, max_tokens: 10 }

test.each([
  'user:sentinel-password@localhost:8000',
  'localhost:8000?token=sentinel-query',
  '/api?token=sentinel-query',
  'http:/user:sentinel-password@host',
  'http:user:sentinel-password@host',
  'http:\\\\user:sentinel-password@host',
  'ftp://user:sentinel-password@host',
  'http://user:pa sentinel-password@host',
  'http://user:p"sentinel-password@host',
])('malformed base URL %s', async (baseURL) => {
  const client = new AnthropicClient({
    baseURL,
    fetch: async () => {
      throw new Error(`Failed to fetch "${baseURL}"`)
    },
  })
  for (const request of [() => client.messages(params), () => client.listModels()]) {
    const error = await request().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    checkError(error)
  }
})

test('invalid API key fails at request time', async () => {
  const client = new AnthropicClient({ apiKey: 'sentinel\nkey' })
  const error = await client.messages(params).catch((e: unknown) => e)
  expect(inspect(error, { depth: 20, showHidden: true })).not.toContain('sentinel')
  expect(error).toHaveProperty('message', expect.stringContaining('[API key]'))
})

test('preserves the caller abort reason during the request', async () => {
  const controller = new AbortController()
  const reason = new Error(`stop ${base}?token=value`)
  const client = new AnthropicClient({
    fetch: async () => {
      controller.abort(reason)
      throw reason
    },
  })
  await expect(client.messages({ ...params, signal: controller.signal })).rejects.toBe(reason)
})

test('preserves the caller abort reason while reading the stream', async () => {
  const controller = new AbortController()
  const reason = new Error(`stop ${base}?token=value`)
  const body = new ReadableStream({
    start(stream) {
      controller.signal.addEventListener('abort', () => stream.error(reason))
    },
  })
  const client = new AnthropicClient({ fetch: async () => new Response(body) })
  const stream = await client.messages({ ...params, signal: controller.signal })
  const reading = stream.getReader().read()
  controller.abort(reason)
  await expect(reading).rejects.toBe(reason)
})
