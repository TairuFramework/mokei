import { transportFailureOf } from '@mokei/context-client'
import { createRuntime } from '@sozai/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { AuthRequiredError, NetworkError } from '../src/errors.js'
import { createOAuthMiddleware } from '../src/oauth/middleware.js'
import { createMemoryTokenStore } from '../src/oauth/store.js'
import {
  type ConnectionEvent,
  type FetchLike,
  type FetchMiddleware,
  HTTPTransport,
} from '../src/transport.js'

const URL_MCP = 'https://example.test/mcp'

type Frame = { id?: unknown; error?: { code: number; message: string; data?: unknown } }

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

const ok = (id: number) => json({ jsonrpc: '2.0', id, result: {} })

function setup(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  extra: { timeout?: number; fetchMiddleware?: FetchMiddleware } = {},
) {
  const transport = new HTTPTransport({
    url: URL_MCP,
    runtime: createRuntime({ fetch: fetch as typeof globalThis.fetch }),
    ...extra,
  })
  const events: Array<ConnectionEvent> = []
  transport.connectionEvents.on('connection', (event) => {
    events.push(event)
  })
  const send = (id: number, method = 'tools/list') =>
    transport.write({ jsonrpc: '2.0', id, method } as never)
  const frame = async () => (await transport.read()).value as Frame
  return { transport, events, send, frame }
}

const reject = () => Promise.reject(new TypeError('fetch failed'))

describe('connection loss detection', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test('a network failure on the MCP URL brands the frame and emits failed', async () => {
    const { transport, events, send, frame } = setup(reject)
    await send(1)
    const value = await frame()
    expect(transportFailureOf(value.error)).toEqual({ kind: 'network' })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'failed',
      error: { name: 'NetworkError', url: URL_MCP },
    })
    await transport.dispose()
  })

  test('an OAuth subrequest failure is not loss', async () => {
    const middleware: FetchMiddleware = (next) => async (url, init) => {
      await next('https://as.example/token')
      return next(url, init)
    }
    const { transport, events, send, frame } = setup(reject, { fetchMiddleware: middleware })
    await send(1)
    const value = await frame()
    expect(transportFailureOf(value.error)).toBeUndefined()
    expect(events).toEqual([])
    await transport.dispose()
  })

  test('a middleware throw is not loss', async () => {
    const middleware: FetchMiddleware = () => async () => {
      throw new Error('store broken')
    }
    const { transport, events, send, frame } = setup(reject, { fetchMiddleware: middleware })
    await send(1)
    const value = await frame()
    expect(transportFailureOf(value.error)).toBeUndefined()
    expect(events).toEqual([])
    await transport.dispose()
  })

  test('an AuthRequiredError from a middleware brands auth-required without an event', async () => {
    const middleware: FetchMiddleware = () => async () => {
      throw new AuthRequiredError({ message: 'sign in needed' })
    }
    const { transport, events, send, frame } = setup(reject, { fetchMiddleware: middleware })
    await send(1)
    const value = await frame()
    expect(transportFailureOf(value.error)).toEqual({ kind: 'auth-required' })
    expect(events).toEqual([])
    await transport.dispose()
  })

  describe('caller abort, timeout and dispose are not loss', () => {
    const hang = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, rejectFn) => {
        init?.signal?.addEventListener('abort', () =>
          rejectFn(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        )
      })

    test('abort', async () => {
      const callerAbort = new AbortController()
      const middleware: FetchMiddleware = (next) => (url, init) => {
        setTimeout(() => callerAbort.abort(), 5)
        return next(url, { ...init, signal: callerAbort.signal })
      }
      const { transport, events, send, frame } = setup(hang, { fetchMiddleware: middleware })
      await send(1)
      const value = await frame()
      expect(callerAbort.signal.aborted).toBe(true)
      expect(transportFailureOf(value.error)).toBeUndefined()
      expect(events).toEqual([])
      await transport.dispose()
    })

    test('timeout', async () => {
      const { transport, events, send, frame } = setup(hang, { timeout: 20 })
      await send(1)
      const value = await frame()
      expect(transportFailureOf(value.error)).toEqual({ kind: 'timeout' })
      expect(events).toEqual([])
      await transport.dispose()
    })

    const openBody = async (_url: string, init?: RequestInit) => {
      const body = new ReadableStream({
        start: (controller) => {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'application/json' } })
    }

    test('abort while the answer is read', async () => {
      const callerAbort = new AbortController()
      const middleware: FetchMiddleware = (next) => (url, init) => {
        return next(url, { ...init, signal: callerAbort.signal })
      }
      const { transport, events, send, frame } = setup(openBody, { fetchMiddleware: middleware })
      setTimeout(() => callerAbort.abort(), 5)
      await send(1)
      const value = await frame()
      expect(value).toMatchObject({ id: 1, error: { message: 'Request was aborted' } })
      expect(transportFailureOf(value.error)).toBeUndefined()
      expect(events).toEqual([])
      await transport.dispose()
    })

    test('dispose while the answer is read', async () => {
      const { transport, events, send } = setup(openBody)
      const pending = send(1)
      await new Promise((resolve) => setTimeout(resolve, 5))
      await transport.dispose()
      await pending
      expect(events).toEqual([])
    })

    test('dispose mid-request', async () => {
      const { transport, events, send } = setup(hang)
      const pending = send(1)
      await Promise.resolve()
      await transport.dispose()
      await pending
      expect(events).toEqual([])
    })
  })

  test('5xx is http, not loss', async () => {
    const { transport, events, send, frame } = setup(
      async () => new Response('down', { status: 503 }),
    )
    await send(1)
    const value = await frame()
    expect(transportFailureOf(value.error)).toEqual({ kind: 'http', status: 503 })
    expect(events).toEqual([])
    await transport.dispose()
  })

  test('session 404 brands session-expired and emits', async () => {
    let calls = 0
    const { transport, events, send, frame } = setup(async () => {
      calls += 1
      return calls === 1
        ? json({ jsonrpc: '2.0', id: 1, result: {} }, 200, { 'Mcp-Session-Id': 'abc' })
        : new Response('gone', { status: 404 })
    })
    await send(1)
    await frame()
    await send(2)
    const value = await frame()
    expect(transportFailureOf(value.error)).toEqual({ kind: 'session-expired' })
    expect(events).toEqual([{ type: 'session-expired' }])
    await transport.dispose()
  })

  test('server-sent data never reads as a transport failure', async () => {
    const { transport, events, send, frame } = setup(async () =>
      json(
        {
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: -32000,
            message: 'x',
            data: { 'dev.mokei/transport': { kind: 'network' } },
          },
        },
        400,
      ),
    )
    await send(1)
    const value = await frame()
    expect(transportFailureOf(value.error)).toBeUndefined()
    expect(events).toEqual([])
    await transport.dispose()
  })

  test('a 401 carrying a JSON-RPC error brands http 401 and keeps the server error', async () => {
    const { transport, events, send, frame } = setup(async () =>
      json(
        { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'revoked', data: { a: 1 } } },
        401,
      ),
    )
    await send(1)
    const value = await frame()
    expect(transportFailureOf(value.error)).toEqual({ kind: 'http', status: 401 })
    expect(value.error).toMatchObject({ code: -32000, message: 'revoked', data: { a: 1 } })
    expect(events).toEqual([])
    await transport.dispose()
  })

  test.each([
    ['an array', [1, 'a']],
    ['a string', 'text'],
    ['a number', 5],
    ['null', null],
    ['an object', { a: 1 }],
    ['absent', undefined],
  ])('a 401 keeps %s server data exactly and still brands http 401', async (_name, data) => {
    const error: Record<string, unknown> = { code: -32000, message: 'revoked' }
    if (data !== undefined) error.data = data
    const { transport, send, frame } = setup(async () =>
      json({ jsonrpc: '2.0', id: 1, error }, 401),
    )
    await send(1)
    const value = await frame()
    expect(transportFailureOf(value.error)).toEqual({ kind: 'http', status: 401 })
    if (data === undefined) expect(value.error).not.toHaveProperty('data')
    else expect(value.error?.data).toEqual(data)
    await transport.dispose()
  })

  test('URLs with apostrophes are redacted from the message and toString', () => {
    const url = "https://example.test/api/s/'SECRETPATH/mcp?api_key=SECRETQUERY"
    const error = new NetworkError({ url, cause: new TypeError(`fetch failed ${url}`) })
    expect(error.message).not.toContain('SECRET')
    expect(String(error)).not.toContain('SECRET')
  })

  test('inspecting the error never shows URL secrets, even in nested causes', async () => {
    const util = 'node:util'
    const { inspect } = (await import(util)) as {
      inspect: (value: unknown, opts: object) => string
    }
    const url = 'https://example.test/api/s/SECRETPATH/mcp?api_key=SECRETQUERY'
    const inner = new Error(`inner ${url}`)
    const cause = new TypeError(`fetch failed ${url}`, { cause: inner })
    const error = new NetworkError({ url, cause })
    expect(inspect(error, { depth: 10 })).not.toContain('SECRET')
    expect((error.cause as Error).name).toBe('TypeError')
    expect((error.cause as Error).message).toContain('https://example.test')
    expect(error.url).toBe(url)
  })

  test.each([
    ['https:example.test/SECRET?token=SECRET'],
    ['https:/example.test/SECRET?token=SECRET'],
    ['data:text/plain;base64,SECRET'],
    ['wss:example.test/SECRET?token=SECRET'],
    ['https://example.test/SECRET?token=SECRET'],
  ])('URL form %s is redacted everywhere', async (form) => {
    const util = 'node:util'
    const { inspect } = (await import(util)) as {
      inspect: (value: unknown, opts: object) => string
    }
    const error = new NetworkError({
      url: 'https://example.test/mcp',
      cause: new TypeError(`fetch failed ${form} (retry)`),
    })
    expect(error.message).not.toContain('SECRET')
    expect(String(error)).not.toContain('SECRET')
    expect((error.cause as Error).message).not.toContain('SECRET')
    expect((error.cause as Error).stack).not.toContain('SECRET')
    expect(inspect(error, { depth: 10 })).not.toContain('SECRET')
    expect(error.message).toContain('(retry)')
  })

  test('plain text with a colon is not over-redacted', () => {
    const error = new NetworkError({
      url: 'https://example.test/mcp',
      cause: new Error('connect failed: ECONNREFUSED at 127.0.0.1:8080'),
    })
    expect(error.message).toContain('connect failed: ECONNREFUSED at 127.0.0.1:8080')
  })

  test('the cause name comes from an allowlist', async () => {
    const util = 'node:util'
    const { inspect } = (await import(util)) as {
      inspect: (value: unknown, opts: object) => string
    }
    const bad = new Error('boom')
    bad.name = 'https://example.test/SECRET?token=SECRET'
    const error = new NetworkError({ url: 'https://example.test/mcp', cause: bad })
    const cause = error.cause as Error
    expect(cause.name).toBe('Error')
    expect(cause.stack).not.toContain('SECRET')
    expect(inspect(error, { depth: 10 })).not.toContain('SECRET')
    const abort = new Error('x')
    abort.name = 'AbortError'
    expect((new NetworkError({ url: 'https://e.test', cause: abort }).cause as Error).name).toBe(
      'AbortError',
    )
  })

  test('the MCP URL secret never reaches the error message or the JSON-RPC error text', async () => {
    const secretURL = 'https://example.test/api/s/SECRETPATH/mcp?api_key=SECRETQUERY'
    const transport = new HTTPTransport({
      url: secretURL,
      runtime: createRuntime({
        fetch: (async () => {
          throw new TypeError(`fetch failed for ${secretURL}`)
        }) as typeof globalThis.fetch,
      }),
    })
    const errors: Array<Error> = []
    transport.connectionEvents.on('connection', (event) => {
      if (event.type === 'failed') errors.push(event.error)
    })
    await transport.write({ jsonrpc: '2.0', id: 1, method: 'tools/list' } as never)
    const value = (await transport.read()).value as Frame
    const text = JSON.stringify(value.error) + errors.map((e) => e.message).join()
    expect(errors).toHaveLength(1)
    expect(text).not.toContain('SECRET')
    expect(errors[0]?.message).toContain('https://example.test')
    await transport.dispose()
  })

  test('listen reports after two consecutive network failures', async () => {
    let mode: 'fail' | 'ok' = 'fail'
    const { transport, events, send, frame } = setup(async () =>
      mode === 'fail' ? reject() : ok(0),
    )
    await send(1, 'subscriptions/listen')
    await frame()
    expect(events).toEqual([])
    await send(2, 'subscriptions/listen')
    await frame()
    expect(events).toHaveLength(1)

    const second = setup(async () => (mode === 'fail' ? reject() : ok(3)))
    await second.send(1, 'subscriptions/listen')
    await second.frame()
    mode = 'ok'
    await second.send(2, 'subscriptions/listen')
    await second.frame()
    mode = 'fail'
    await second.send(3, 'subscriptions/listen')
    await second.frame()
    expect(second.events).toEqual([])
    await second.transport.dispose()

    const other = setup(reject)
    await other.send(1, 'tools/list')
    await other.frame()
    expect(other.events).toHaveLength(1)
    await other.transport.dispose()
    await transport.dispose()
  })

  describe('GET stream', () => {
    function stream(get: FetchLike) {
      const fetch: FetchLike = async (url, init) => {
        if (init?.method === 'GET') return get(url, init)
        return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': 'sess' } })
      }
      return setup(fetch as never)
    }

    const refused = (status: number) => new Response(null, { status })
    const open = () =>
      new Response(new ReadableStream(), {
        headers: { 'Content-Type': 'text/event-stream' },
      })

    async function initialize(transport: HTTPTransport) {
      await transport.write({ jsonrpc: '2.0', method: 'notifications/initialized' })
      await vi.advanceTimersByTimeAsync(0)
    }

    function sessions(...responses: Array<Response>) {
      const gets: Array<string | null> = []
      const signals: Array<AbortSignal | null | undefined> = []
      const client = setup(async (_, init) => {
        if (init?.method === 'GET') {
          gets.push(new Headers(init.headers).get('Mcp-Session-Id'))
          signals.push(init.signal)
          return responses.shift() ?? open()
        }
        const { method, id } = JSON.parse(String(init?.body ?? '{}'))
        if (method === 'initialize') {
          return json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25' } }, 200, {
            'Mcp-Session-Id': `s${id}`,
          })
        }
        return new Response(null, { status: 202 })
      })
      async function handshake(id: number) {
        const before = gets.slice()
        await client.send(id, 'initialize')
        await client.frame()
        expect(gets).toEqual(before)
        await initialize(client.transport)
      }
      return { ...client, gets, signals, handshake }
    }

    test.each([404, 405])('a new handshake opens a stream after GET %i', async (status) => {
      vi.useFakeTimers()
      const { transport, gets, handshake } = sessions(refused(status))
      await handshake(1)
      await handshake(2)
      expect(gets).toEqual(['s1', 's2'])
      await transport.dispose()
    })

    test('a new handshake aborts and replaces an open stream', async () => {
      vi.useFakeTimers()
      const { transport, gets, signals, handshake } = sessions()
      await handshake(1)
      expect(signals[0]?.aborted).toBe(false)
      await handshake(2)
      expect(signals[0]?.aborted).toBe(true)
      expect(gets).toEqual(['s1', 's2'])
      expect(signals[1]?.aborted).toBe(false)
      await transport.dispose()
    })

    test.each([false, true])(
      'a new handshake resets refusal state after retry = %s',
      async (retry) => {
        vi.useFakeTimers()
        const { transport, gets, handshake, send, events } = sessions(
          refused(401),
          ...(retry ? [refused(401)] : []),
          refused(403),
        )
        await handshake(1)
        if (retry) await send(3)
        await vi.advanceTimersByTimeAsync(1_000)
        await handshake(2)
        const expected = retry ? ['s1', 's1', 's2'] : ['s1', 's2']
        expect(gets).toEqual(expected)
        expect(events).toEqual([
          { type: 'stream-refused', status: 401 },
          { type: 'stream-refused', status: 403 },
        ])
        await send(4)
        expect(gets).toEqual([...expected, 's2'])
        await transport.dispose()
      },
    )

    test('brief openings reset reporting but preserve the 30 second retry interval', async () => {
      vi.useFakeTimers()
      let count = 0
      const { transport, send, events } = stream(async () =>
        ++count % 2 === 1
          ? refused(403)
          : new Response('', { headers: { 'Content-Type': 'text/event-stream' } }),
      )
      await initialize(transport)
      for (let id = 1; id <= 60; id++) {
        await vi.advanceTimersByTimeAsync(1_000)
        await send(id)
      }
      expect(count).toBe(5)
      expect(events).toEqual(
        Array.from({ length: 3 }, () => ({ type: 'stream-refused', status: 403 })),
      )
      await transport.dispose()
    })

    test('the next success retries immediately after a long stream ends and reconnect is refused', async () => {
      vi.useFakeTimers()
      const body = new TransformStream()
      const get = vi
        .fn(async () => refused(401))
        .mockResolvedValueOnce(refused(401))
        .mockResolvedValueOnce(
          new Response(body.readable, { headers: { 'Content-Type': 'text/event-stream' } }),
        )
      const { transport, send } = stream(get)
      await initialize(transport)
      await send(1)
      await vi.advanceTimersByTimeAsync(31_000)
      await body.writable.close()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(get).toHaveBeenCalledTimes(3)
      await send(2)
      expect(get).toHaveBeenCalledTimes(4)
      await transport.dispose()
    })

    test('a failed POST does not restart a refused stream', async () => {
      vi.useFakeTimers()
      const get = vi.fn(async () => refused(401))
      const { transport, send, frame } = setup(async (_, init) => {
        if (init?.method === 'GET') return get()
        if (JSON.parse(String(init?.body ?? '{}')).method === 'notifications/initialized')
          return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': 'sess' } })
        return new Response(null, { status: 500 })
      })
      await initialize(transport)
      await send(1)
      expect(transportFailureOf((await frame()).error)).toMatchObject({ kind: 'http', status: 500 })
      expect(get).toHaveBeenCalledTimes(1)
      await transport.dispose()
    })

    test('a successful tool annotation refresh restarts a refused stream', async () => {
      vi.useFakeTimers()
      const get = vi.fn(async () => open()).mockResolvedValueOnce(refused(401))
      const posts: Array<string> = []
      const { transport } = setup(async (_, init) => {
        if (init?.method === 'GET') return get()
        const { method, id } = JSON.parse(String(init?.body ?? '{}'))
        posts.push(method)
        if (method === 'tools/call') {
          return json(
            {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32020,
                message: 'Bad Request',
                data: { mismatch: { header: 'Mcp-Param-Region', body: 'region' } },
              },
            },
            400,
          )
        }
        if (method === 'tools/list') return json({ jsonrpc: '2.0', id, result: { tools: [] } })
        return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': 'sess' } })
      })
      await initialize(transport)
      await transport.write({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search', arguments: {} },
      })
      expect(posts).toEqual(['notifications/initialized', 'tools/call', 'tools/list'])
      expect(get).toHaveBeenCalledTimes(2)
      await transport.dispose()
    })

    test('OAuth sign-in on a request restores the stream with the new token', async () => {
      const issuer = 'https://as.example.test'
      const authorize = vi.fn(async ({ state }: { state: string }) => ({
        state,
        code: 'good',
        redirectURI: 'http://127.0.0.1:5555/cb',
      }))
      const fetchMiddleware = createOAuthMiddleware({
        clientID: 'c',
        resource: URL_MCP,
        scopes: ['read'],
        handler: { authorize },
        store: createMemoryTokenStore(),
      })
      const tokens: Array<string | null> = []
      const { transport, events, send, frame } = setup(
        async (url, init) => {
          if (url.includes('oauth-protected-resource'))
            return json({ resource: URL_MCP, authorization_servers: [issuer] })
          if (url.endsWith('oauth-authorization-server'))
            return json({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              code_challenge_methods_supported: ['S256'],
            })
          if (url === `${issuer}/token`)
            return json({ access_token: 'fresh', token_type: 'Bearer', expires_in: 3600 })
          const token = new Headers(init?.headers).get('Authorization')
          if (init?.method === 'GET') tokens.push(token)
          if (JSON.parse(String(init?.body ?? '{}')).method === 'notifications/initialized') {
            return new Response(null, { status: 202, headers: { 'Mcp-Session-Id': 'sess' } })
          }
          if (!token)
            return new Response(null, {
              status: 401,
              headers: {
                'WWW-Authenticate':
                  'Bearer resource_metadata="https://example.test/.well-known/oauth-protected-resource/mcp"',
              },
            })
          return init?.method === 'GET' ? open() : ok(1)
        },
        { fetchMiddleware },
      )
      await transport.write({ jsonrpc: '2.0', method: 'notifications/initialized' })
      await vi.waitFor(() => expect(events).toEqual([{ type: 'stream-refused', status: 401 }]))
      expect(authorize).not.toHaveBeenCalled()
      await send(1)
      expect(await frame()).toMatchObject({ id: 1, result: {} })
      expect(authorize).toHaveBeenCalledTimes(1)
      await vi.waitFor(() => expect(tokens).toEqual([null, 'Bearer fresh']))
      await transport.dispose()
    })

    test.each([400, 401, 403])('HTTP %i stops the stream and is reported once', async (status) => {
      vi.useFakeTimers()
      const get = vi.fn(async () => refused(status))
      const { transport, events } = stream(get)
      await initialize(transport)
      await vi.advanceTimersByTimeAsync(300_000)
      expect(get).toHaveBeenCalledTimes(1)
      expect(events).toEqual([{ type: 'stream-refused', status }])
      await transport.dispose()
    })

    test('AuthRequiredError stops the stream and is reported as 401', async () => {
      vi.useFakeTimers()
      const get = vi.fn(async () => {
        throw new AuthRequiredError()
      })
      const { transport, events } = setup(reject, {
        fetchMiddleware: () => async (_, init) =>
          init?.method === 'GET'
            ? get()
            : new Response(null, { status: 202, headers: { 'Mcp-Session-Id': 'sess' } }),
      })
      await initialize(transport)
      await vi.advanceTimersByTimeAsync(300_000)
      expect(get).toHaveBeenCalledTimes(1)
      expect(events).toEqual([{ type: 'stream-refused', status: 401 }])
      await transport.dispose()
    })

    test('the next successful request opens the stream again', async () => {
      vi.useFakeTimers()
      const pending = Promise.withResolvers<Response>()
      const get = vi.fn(async () => pending.promise).mockResolvedValueOnce(refused(401))
      const { transport, send } = stream(get)
      await initialize(transport)
      await Promise.all([send(1), send(2)])
      expect(get).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(30_000)
      await send(3)
      expect(get).toHaveBeenCalledTimes(2)
      pending.resolve(open())
      await vi.advanceTimersByTimeAsync(30_000)
      await send(4)
      expect(get).toHaveBeenCalledTimes(2)
      await transport.dispose()
    })

    test('a stream that is refused every time is tried at most every 30 s', async () => {
      vi.useFakeTimers()
      const get = vi.fn(async () => refused(403))
      const { transport, send, events } = stream(get)
      await initialize(transport)
      for (let id = 1; id <= 60; id++) {
        await vi.advanceTimersByTimeAsync(1_000)
        await send(id)
        expect(get).toHaveBeenCalledTimes(id < 31 ? 2 : 3)
      }
      await vi.advanceTimersByTimeAsync(60_000)
      expect(get.mock.calls.length).toBeLessThanOrEqual(4)
      expect(events).toHaveLength(1)
      await transport.dispose()
    })

    test('a second refusal is reported after a stream opened in between', async () => {
      vi.useFakeTimers()
      const get = vi
        .fn(async () => refused(403))
        .mockResolvedValueOnce(refused(400))
        .mockResolvedValueOnce(
          new Response('', { headers: { 'Content-Type': 'text/event-stream' } }),
        )
      const { transport, send, events } = stream(get)
      await initialize(transport)
      await send(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(events).toEqual([
        { type: 'stream-refused', status: 400 },
        { type: 'stream-refused', status: 403 },
      ])
      await transport.dispose()
    })

    test('an invalid stream response does not reset refusal reporting', async () => {
      vi.useFakeTimers()
      const get = vi
        .fn(async () => refused(403))
        .mockResolvedValueOnce(refused(401))
        .mockResolvedValueOnce(new Response('not an event stream'))
      const { transport, send, events } = stream(get)
      await initialize(transport)
      await send(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(get).toHaveBeenCalledTimes(3)
      expect(events).toEqual([{ type: 'stream-refused', status: 401 }])
      await transport.dispose()
    })

    test('a refusal after disposal is ignored', async () => {
      vi.useFakeTimers()
      const pending = Promise.withResolvers<Response>()
      const { transport, events } = stream(() => pending.promise)
      await initialize(transport)
      await transport.dispose()
      pending.resolve(refused(401))
      await vi.advanceTimersByTimeAsync(0)
      expect(events).toEqual([])
    })

    test('HTTP 500 still reconnects', async () => {
      vi.useFakeTimers()
      const get = vi.fn(async () => open()).mockResolvedValueOnce(refused(500))
      const { transport, events } = stream(get)
      await initialize(transport)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(get).toHaveBeenCalledTimes(2)
      expect(events).toEqual([])
      await transport.dispose()
    })

    test('reports after two consecutive network failures', async () => {
      vi.useFakeTimers()
      const get = vi.fn<FetchLike>(reject)
      const { transport, events } = stream(get)
      await transport.write({ jsonrpc: '2.0', method: 'notifications/initialized' } as never)
      await vi.advanceTimersByTimeAsync(0)
      expect(get).toHaveBeenCalledTimes(1)
      expect(events).toEqual([])
      await vi.advanceTimersByTimeAsync(1_100)
      expect(get).toHaveBeenCalledTimes(2)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ type: 'failed' })
      await transport.dispose()
    })

    test('a new handshake starts counting network failures again', async () => {
      vi.useFakeTimers()
      const { transport, events } = stream(reject)
      await initialize(transport)
      await initialize(transport)
      expect(events).toEqual([])
      await vi.advanceTimersByTimeAsync(1_100)
      expect(events).toHaveLength(1)
      await transport.dispose()
    })

    test('a late 404 of the old session keeps the new session', async () => {
      vi.useFakeTimers()
      const late = Promise.withResolvers<Response>()
      const { transport, send, frame, events } = setup(async (_, init) => {
        if (init?.method === 'GET') return late.promise
        const { method, id } = JSON.parse(String(init?.body ?? '{}'))
        if (method !== 'initialize') return new Response(null, { status: 202 })
        return json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25' } }, 200, {
          'Mcp-Session-Id': `s${id}`,
        })
      })
      await send(1, 'initialize')
      await frame()
      await initialize(transport)
      await send(2, 'initialize')
      await frame()
      late.resolve(refused(404))
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.sessionID).toBe('s2')
      expect(events).toEqual([])
      await transport.dispose()
    })

    test('405 emits nothing', async () => {
      vi.useFakeTimers()
      const get = vi.fn<FetchLike>(async () => new Response('', { status: 405 }))
      const { transport, events } = stream(get)
      await transport.write({ jsonrpc: '2.0', method: 'notifications/initialized' } as never)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(get).toHaveBeenCalledTimes(1)
      expect(events).toEqual([])
      await transport.dispose()
    })

    test('404 on a live session reports session-expired', async () => {
      vi.useFakeTimers()
      const get = vi.fn<FetchLike>(async () => new Response('', { status: 404 }))
      const { transport, events } = stream(get)
      await transport.write({ jsonrpc: '2.0', method: 'notifications/initialized' } as never)
      await vi.advanceTimersByTimeAsync(0)
      expect(events).toEqual([{ type: 'session-expired' }])
      await transport.dispose()
    })
  })
})
