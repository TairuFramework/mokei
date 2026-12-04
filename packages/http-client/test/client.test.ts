import { ContextClient } from '@mokei/context-client'
import { afterEach, beforeEach, describe, expect, type Mock, test, vi } from 'vitest'

import { type ClientAssertionSigner, createHTTPClient } from '../src/index.js'

const TEST_URL = 'http://localhost:3000/mcp'

const DISCOVER_RESULT = {
  resultType: 'complete',
  supportedVersions: ['2026-07-28'],
  capabilities: { tools: {} },
  ttlMs: 0,
  cacheScope: 'private',
}

type PostedMessage = { id?: number; method?: string }

function answerDiscover(
  otherwise: (message: PostedMessage) => Response,
): (url: string, init: { body?: string }) => Response {
  return (_url, init) => {
    const message: PostedMessage = init.body == null ? {} : JSON.parse(init.body)
    if (message.method !== 'server/discover') {
      return otherwise(message)
    }
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: message.id, result: DISCOVER_RESULT }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }
}

describe('createHTTPClient', () => {
  let fetchMock: Mock

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('returns a ContextClient instance', () => {
    const client = createHTTPClient({ url: TEST_URL, protocolVersion: '2025-11-25' })
    expect(client).toBeInstanceOf(ContextClient)
  })

  test('forwards protocolVersionHeader to the transport, seeding the initialize request', async () => {
    fetchMock.mockImplementation((_url: string, init: { body?: string }) => {
      const message: PostedMessage = init.body == null ? {} : JSON.parse(init.body)
      if (message.method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'test-server', version: '1.0' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const client = createHTTPClient({
      url: TEST_URL,
      protocolVersion: '2025-11-25',
      protocolVersionHeader: '2024-11-05',
    })
    await client.initialize()

    const [, options] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }]
    expect(options.headers['MCP-Protocol-Version']).toBe('2024-11-05')

    await client.dispose()
  })

  test('speaks the revision it is given rather than a fixed one', async () => {
    fetchMock.mockImplementation(answerDiscover(() => new Response(null, { status: 202 })))

    const client = createHTTPClient({ url: TEST_URL, protocolVersion: '2026-07-28' })
    void client.request('tools/list', {}).catch(() => {})
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
    })

    for (const [, options] of fetchMock.mock.calls as Array<
      [string, { headers: Record<string, string> }]
    >) {
      expect(options.headers['MCP-Protocol-Version']).toBe('2026-07-28')
    }

    await client.dispose()
  })

  test('a 400 carrying a malformed error frame still settles the caller', async () => {
    fetchMock.mockImplementation(
      answerDiscover(
        (message) =>
          new Response(
            JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32022 } }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            },
          ),
      ),
    )

    const client = createHTTPClient({ url: TEST_URL, protocolVersion: '2026-07-28' })
    await expect(client.request('tools/list', {})).rejects.toThrow(/HTTP 400/)

    await client.dispose()
  })

  test.each([
    ['a string', 'only 2025-11-25'],
    ['null', null],
    ['an array', ['2025-11-25']],
  ])('a 400 whose error.data is %s rejects the caller with the server error', async (_l, data) => {
    fetchMock.mockImplementation(
      answerDiscover(
        (message) =>
          new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32022, message: 'Unsupported protocol version', data },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    )

    const client = createHTTPClient({ url: TEST_URL, protocolVersion: '2026-07-28' })
    await expect(client.request('tools/list', {})).rejects.toThrow('Unsupported protocol version')

    await client.dispose()
  })

  test('forwards a listRoots handler, declaring the roots capability on the handshake', async () => {
    fetchMock.mockImplementation((_url: string, init: { body?: string }) => {
      const message: PostedMessage = init.body == null ? {} : JSON.parse(init.body)
      if (message.method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'test-server', version: '1.0' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const client = createHTTPClient({
      url: TEST_URL,
      protocolVersion: '2025-11-25',
      listRoots: [{ uri: 'file:///work', name: 'work' }],
    })
    await client.initialize()

    const [, options] = fetchMock.mock.calls[0] as [string, { body?: string }]
    const body = JSON.parse(options.body as string) as {
      params?: { capabilities?: { roots?: unknown } }
    }
    expect(body.params?.capabilities?.roots).toEqual({})

    await client.dispose()
  })

  test('a 2026-07-28 cancellation is sent carrying its protocol version', async () => {
    fetchMock.mockImplementation(answerDiscover(() => new Response(null, { status: 202 })))

    const client = createHTTPClient({ url: TEST_URL, protocolVersion: '2026-07-28' })
    const controller = new AbortController()
    const pending = client.request('tools/list', {}, { signal: controller.signal })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled()
    })
    controller.abort()
    await expect(pending).rejects.toThrow()

    type Call = [string, { headers: Record<string, string>; body?: string }]
    const findCancelled = (): Call | undefined =>
      (fetchMock.mock.calls as Array<Call>).find((call) => {
        const body = call[1].body
        return (
          body != null &&
          (JSON.parse(body) as { method?: string }).method === 'notifications/cancelled'
        )
      })

    await vi.waitFor(() => {
      expect(findCancelled()).toBeDefined()
    })
    const call = findCancelled() as Call
    const body = JSON.parse(call[1].body as string) as { params?: Record<string, unknown> }
    const meta = body.params?._meta as Record<string, unknown> | undefined
    expect(meta?.['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28')
    expect(meta).not.toHaveProperty('io.modelcontextprotocol/clientCapabilities')
    expect(call[1].headers['MCP-Protocol-Version']).toBe('2026-07-28')

    await client.dispose()
  })

  describe('clientCredentials', () => {
    const issuer = 'https://as.example.com'
    const extensionID = 'io.modelcontextprotocol/oauth-client-credentials'
    const signer: ClientAssertionSigner = {
      alg: 'EdDSA',
      async sign() {
        return new Uint8Array([1, 2, 3])
      },
    }
    const clientCredentials = { clientID: 'svc', issuer, signer }

    function json(body: unknown, status = 200): Response {
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    function protectedServer() {
      const bodies: Array<{ method?: string; params?: Record<string, unknown> }> = []
      let tokenRequests = 0
      fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) => {
        if (url.includes('/.well-known/oauth-protected-resource')) {
          return json({ resource: TEST_URL, authorization_servers: [issuer] })
        }
        if (url === `${issuer}/.well-known/oauth-authorization-server`) {
          return json({ issuer, token_endpoint: `${issuer}/token` })
        }
        if (url === `${issuer}/token`) {
          tokenRequests += 1
          return json({ access_token: 'tok-1', token_type: 'Bearer', expires_in: 3600 })
        }
        if (new Headers(init.headers).get('Authorization') !== 'Bearer tok-1') {
          return new Response('unauth', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
        }
        if (init.method !== 'POST' || init.body == null) return new Response(null, { status: 405 })
        const message = JSON.parse(String(init.body)) as {
          id?: number
          method?: string
          params?: Record<string, unknown>
        }
        bodies.push(message)
        if (message.id == null) return new Response(null, { status: 202 })
        if (message.method === 'initialize') {
          return json({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              serverInfo: { name: 's', version: '1' },
            },
          })
        }
        return json({ jsonrpc: '2.0', id: message.id, result: DISCOVER_RESULT })
      })
      return { bodies, tokenRequests: () => tokenRequests }
    }

    test('authenticates after a 401 and declares the extension on 2026-07-28', async () => {
      const server = protectedServer()
      const client = createHTTPClient({
        url: TEST_URL,
        protocolVersion: '2026-07-28',
        clientCredentials,
      })
      await client.request('tools/list', {}).catch(() => {})

      expect(server.tokenRequests()).toBe(1)
      const meta = server.bodies[0]?.params?._meta as Record<string, unknown>
      expect(meta['io.modelcontextprotocol/clientCapabilities']).toMatchObject({
        extensions: { [extensionID]: {} },
      })
      await client.dispose()
    })

    test('declares the extension in initialize on 2025-11-25', async () => {
      const server = protectedServer()
      const client = createHTTPClient({
        url: TEST_URL,
        protocolVersion: '2025-11-25',
        clientCredentials,
      })
      await client.initialize()

      expect(server.tokenRequests()).toBe(1)
      const init = server.bodies.find((m) => m.method === 'initialize') as {
        params: { capabilities: { extensions?: Record<string, unknown> } }
      }
      expect(init.params.capabilities.extensions?.[extensionID]).toEqual({})
      await client.dispose()
    })

    test('cannot be combined with fetchMiddleware', () => {
      expect(() =>
        createHTTPClient({
          url: TEST_URL,
          protocolVersion: '2025-11-25',
          clientCredentials,
          fetchMiddleware: (next) => next,
        }),
      ).toThrow('clientCredentials cannot be combined with fetchMiddleware')
    })
  })
})
