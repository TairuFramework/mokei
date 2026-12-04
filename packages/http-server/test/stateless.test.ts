import { ContextServer, type ServerConfig } from '@mokei/context-server'
import { describe, expect, test, vi } from 'vitest'

import {
  createHTTPHandler,
  DEFAULT_MAX_STATELESS_EXCHANGES,
  type HTTPHandler,
  type HTTPHandlerParams,
} from '../src/handler.js'
import { mcpHeaders, statelessHeaders } from './mcp-headers.js'

const SERVER_CONFIG: ServerConfig = {
  name: 'stateless-test-server',
  version: '1.0.0',
  protocolVersions: ['2026-07-28', '2025-11-25'],
  tools: {
    echo: {
      description: 'Echo input',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      handler: async ({ input }) => ({
        content: [{ type: 'text', text: (input as { text: string }).text }],
      }),
    },
  },
}

function createHandler(overrides?: Partial<HTTPHandlerParams>) {
  return createHTTPHandler({
    createServer: ({ transport }) => new ContextServer({ ...SERVER_CONFIG, transport }),
    ...overrides,
  })
}

function statelessRequest(
  method: string,
  params: Record<string, unknown> = {},
  requestID: string | number = 1,
  version = '2026-07-28',
  signal?: AbortSignal,
): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version,
      ...mcpHeaders(method, params),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestID,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
        },
      },
    }),
  })
}

function statelessNotification(method: string, params: Record<string, unknown> = {}): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      ...mcpHeaders(method, params),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method,
      params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
    }),
  })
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

type BlockingHarness = {
  handler: HTTPHandler
  servers: Array<ContextServer>
  created: Promise<void>
  releaseTool: () => void
}

function createBlockingHandler(overrides?: Partial<HTTPHandlerParams>): BlockingHarness {
  let releaseTool!: () => void
  const toolGate = new Promise<void>((resolve) => {
    releaseTool = resolve
  })
  const servers: Array<ContextServer> = []
  let serverCreated!: () => void
  const created = new Promise<void>((resolve) => {
    serverCreated = resolve
  })

  const handler = createHTTPHandler({
    createServer: ({ transport }) => {
      const server = new ContextServer({
        ...SERVER_CONFIG,
        tools: {
          block: {
            description: 'Block until released',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            handler: async () => {
              await toolGate
              return { content: [{ type: 'text', text: 'released' }] }
            },
          },
        },
        transport,
      })
      servers.push(server)
      serverCreated()
      return server
    },
    ...overrides,
  })

  return { handler, servers, created, releaseTool }
}

function blockingRequest(signal?: AbortSignal): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      ...mcpHeaders('tools/call', { name: 'block' }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'block',
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })
}

describe('stateless 2026-07-28 POST path', () => {
  test('answers tools/list without a session', async () => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(statelessRequest('tools/list'))

      expect(response.status).toBe(200)
      expect(response.headers.get('Mcp-Session-Id')).toBeNull()
      expect(response.headers.get('Content-Type')).toContain('text/event-stream')

      const messages = await readSSEData(response)
      expect(messages).toHaveLength(1)
      const result = messages[0]?.result as Record<string, unknown>
      expect(result.resultType).toBe('complete')
      expect(result.tools).toEqual([expect.objectContaining({ name: 'echo' })])
    } finally {
      handler.dispose()
    }
  })

  test('answers tools/call without a session', async () => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(
        statelessRequest('tools/call', { name: 'echo', arguments: { text: 'hi' } }, 7),
      )

      expect(response.status).toBe(200)
      const messages = await readSSEData(response)
      expect(messages).toHaveLength(1)
      expect(messages[0]?.id).toBe(7)
      const result = messages[0]?.result as Record<string, unknown>
      expect(result.content).toEqual([{ type: 'text', text: 'hi' }])
    } finally {
      handler.dispose()
    }
  })

  test('two concurrent exchanges reusing the same request id do not cross', async () => {
    const handler = createHandler()
    try {
      const [first, second] = await Promise.all([
        handler.handleRequest(
          statelessRequest('tools/call', { name: 'echo', arguments: { text: 'first' } }, 1),
        ),
        handler.handleRequest(
          statelessRequest('tools/call', { name: 'echo', arguments: { text: 'second' } }, 1),
        ),
      ])

      const [firstMessages, secondMessages] = await Promise.all([
        readSSEData(first),
        readSSEData(second),
      ])
      const texts = [firstMessages, secondMessages].map((messages) => {
        const first = messages[0]
        if (first == null) {
          throw new Error('expected a message')
        }
        return (first.result as { content: Array<{ text: string }> }).content[0]?.text
      })
      expect(texts.sort()).toEqual(['first', 'second'])
    } finally {
      handler.dispose()
    }
  })

  test('a client disconnect tears the exchange down', async () => {
    const { handler, servers, created, releaseTool } = createBlockingHandler()
    try {
      const abort = new AbortController()
      const responsePromise = handler.handleRequest(blockingRequest(abort.signal))
      await created
      abort.abort()

      const response = await responsePromise
      expect(response.status).toBe(503)
      expect(servers).toHaveLength(1)
      await servers[0]?.disposed
      expect(servers[0]?.signal?.aborted).toBe(true)
    } finally {
      releaseTool()
      handler.dispose()
    }
  })

  test('disposing the handler ends an in-flight exchange', async () => {
    const { handler, servers, created, releaseTool } = createBlockingHandler({
      statelessTimeoutMs: 200,
    })
    try {
      const responsePromise = handler.handleRequest(blockingRequest())
      await created

      handler.dispose()

      const response = await responsePromise
      expect(response.status).toBe(503)
      expect(servers).toHaveLength(1)
      await servers[0]?.disposed
      expect(servers[0]?.signal?.aborted).toBe(true)
    } finally {
      releaseTool()
    }
  })

  describe('concurrency cap', () => {
    const untilInFlight = (servers: Array<ContextServer>, count: number): Promise<void> => {
      return vi.waitFor(() => {
        expect(servers).toHaveLength(count)
      })
    }

    test('refuses past the cap and admits again once an exchange completes', async () => {
      const { handler, servers, releaseTool } = createBlockingHandler({
        maxStatelessExchanges: 1,
      })
      try {
        const inFlight = handler.handleRequest(blockingRequest())
        await untilInFlight(servers, 1)

        const refused = await handler.handleRequest(blockingRequest())
        expect(refused.status).toBe(503)
        expect(refused.headers.get('Retry-After')).toBe('1')
        expect(await refused.text()).toBe('Too many stateless exchanges')
        expect(servers).toHaveLength(1)

        releaseTool()
        await (await inFlight).text()

        const admitted = await handler.handleRequest(statelessRequest('tools/list'))
        expect(admitted.status).toBe(200)
        await admitted.text()
      } finally {
        releaseTool()
        handler.dispose()
      }
    })

    test('a sink that throws after settling still releases its slot', async () => {
      const servers: Array<ContextServer> = []
      const handler = createHTTPHandler({
        maxStatelessExchanges: 1,
        createServer: ({ transport }) => {
          const server = new ContextServer({
            ...SERVER_CONFIG,
            tools: {
              boom: {
                description: 'Returns a payload JSON cannot serialize',
                inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                handler: async () => ({ structuredContent: { value: 1n } }) as never,
              },
            },
            transport,
          })
          servers.push(server)
          return server
        },
      })
      try {
        const response = await handler.handleRequest(
          statelessRequest('tools/call', { name: 'boom', arguments: {} }),
        )
        expect(response.status).toBe(200)
        await response.body?.cancel()

        await vi.waitFor(async () => {
          const next = await handler.handleRequest(statelessRequest('tools/list'))
          expect(next.status).toBe(200)
          await next.text()
        })
        await servers[0]?.disposed
        expect(servers[0]?.signal?.aborted).toBe(true)
      } finally {
        handler.dispose()
      }
    })

    test('a notification is still accepted while the cap is full', async () => {
      const { handler, servers, releaseTool } = createBlockingHandler({
        maxStatelessExchanges: 1,
      })
      try {
        const inFlight = handler.handleRequest(blockingRequest())
        await untilInFlight(servers, 1)

        expect((await handler.handleRequest(blockingRequest())).status).toBe(503)

        const acknowledged = await handler.handleRequest(
          statelessNotification('notifications/cancelled', { requestId: 1 }),
        )
        expect(acknowledged.status).toBe(202)

        releaseTool()
        await (await inFlight).text()
      } finally {
        releaseTool()
        handler.dispose()
      }
    })

    test('the default cap applies when the option is omitted', async () => {
      expect(DEFAULT_MAX_STATELESS_EXCHANGES).toBe(100)
      const { handler, servers, releaseTool } = createBlockingHandler()
      const pending: Array<Promise<Response>> = []
      try {
        for (let index = 0; index < DEFAULT_MAX_STATELESS_EXCHANGES; index++) {
          pending.push(handler.handleRequest(blockingRequest()))
        }
        await untilInFlight(servers, DEFAULT_MAX_STATELESS_EXCHANGES)

        const refused = await handler.handleRequest(blockingRequest())
        expect(refused.status).toBe(503)
        expect(refused.headers.get('Retry-After')).toBe('1')
        expect(servers).toHaveLength(DEFAULT_MAX_STATELESS_EXCHANGES)
      } finally {
        releaseTool()
        await Promise.all(pending.map(async (response) => await (await response).text()))
        handler.dispose()
      }
    })
  })

  test('acknowledges a stamped notification on a sessionless POST without dispatching it', async () => {
    const servers: Array<ContextServer> = []
    const handler = createHTTPHandler({
      createServer: ({ transport }) => {
        const server = new ContextServer({ ...SERVER_CONFIG, transport })
        servers.push(server)
        return server
      },
    })
    try {
      const response = await handler.handleRequest(
        statelessNotification('notifications/cancelled', { requestId: 1 }),
      )

      expect(response.status).toBe(202)
      expect(await response.text()).toBe('')
      expect(servers).toHaveLength(1)
      await servers[0]?.disposed
      expect(servers[0]?.signal?.aborted).toBe(true)
    } finally {
      handler.dispose()
    }
  })

  test('an already-aborted request short-circuits before anything is built', async () => {
    let serversCreated = 0
    const handler = createHTTPHandler({
      createServer: ({ transport }) => {
        serversCreated++
        return new ContextServer({ ...SERVER_CONFIG, transport })
      },
    })
    try {
      const abort = new AbortController()
      abort.abort()

      const response = await handler.handleRequest(
        statelessRequest('tools/list', {}, 1, '2026-07-28', abort.signal),
      )

      expect(response.status).toBe(499)
      expect(serversCreated).toBe(0)
    } finally {
      handler.dispose()
    }
  })

  test('a 2025-11-25 request stamped with protocol _meta stays on its session', async () => {
    let serversCreated = 0
    const handler = createHTTPHandler({
      createServer: ({ transport }) => {
        serversCreated++
        return new ContextServer({ ...SERVER_CONFIG, transport })
      },
    })
    try {
      const initialize = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'test-client', version: '1.0.0' },
            },
          }),
        }),
      )
      const sessionID = initialize.headers.get('Mcp-Session-Id')
      expect(sessionID).not.toBeNull()

      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Mcp-Session-Id': sessionID as string,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'echo',
              arguments: { text: 'session' },
              _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' },
            },
          }),
        }),
      )

      expect(response.status).toBe(200)
      const messages = await readSSEData(response)
      expect(messages).toHaveLength(1)
      expect(messages[0]?.id).toBe(2)
      const result = messages[0]?.result as Record<string, unknown>
      expect(result.content).toEqual([{ type: 'text', text: 'session' }])
      expect(serversCreated).toBe(1)
    } finally {
      handler.dispose()
    }
  })

  test('rejects a header that contradicts the request _meta', async () => {
    const handler = createHandler()
    try {
      const body = await statelessRequest('tools/list').json()
      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2025-11-25',
          },
          body: JSON.stringify(body),
        }),
      )
      expect(response.status).toBe(400)
      const error = ((await response.json()) as { error: { code: number; data: unknown } }).error
      expect(error.code).toBe(-32020)
      expect(error.data).toEqual({
        mismatch: { header: 'MCP-Protocol-Version', body: expect.stringContaining('2025-11-25') },
      })
    } finally {
      handler.dispose()
    }
  })

  test('rejects a request whose MCP-Protocol-Version header is absent (SEP-2243)', async () => {
    const handler = createHandler()
    try {
      const body = await statelessRequest('tools/list').json()
      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...mcpHeaders('tools/list') },
          body: JSON.stringify(body),
        }),
      )
      expect(response.status).toBe(400)
      const error = ((await response.json()) as { error: { code: number; data: unknown } }).error
      expect(error.code).toBe(-32020)
      expect(error.data).toEqual({
        mismatch: { header: 'MCP-Protocol-Version', body: expect.stringContaining('absent') },
      })
    } finally {
      handler.dispose()
    }
  })

  test.each([
    ['an unknown method', 'unknown/method', {}, -32601],
    ['a served method failing its schema', 'tools/call', { arguments: {} }, -32602],
  ])('answers %s in a 200 stream, not a 400', async (_, method, params, code) => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(statelessRequest(method, params))
      expect(response.status).toBe(200)
      const messages = await readSSEData(response)
      expect(messages).toHaveLength(1)
      expect(messages[0]).toMatchObject({ id: 1, error: { code } })
    } finally {
      handler.dispose()
    }
  })

  test('surfaces an unsupported revision as 400 with the JSON-RPC error body', async () => {
    const handler = createHTTPHandler({
      createServer: ({ transport }) =>
        new ContextServer({ ...SERVER_CONFIG, protocolVersions: ['2025-11-25'], transport }),
    })
    try {
      const response = await handler.handleRequest(statelessRequest('tools/list'))

      expect(response.status).toBe(400)
      expect(response.headers.get('Content-Type')).toContain('application/json')
      const body = (await response.json()) as {
        id: number
        error: { code: number; data: { supported: Array<string>; requested: string } }
      }
      expect(body.id).toBe(1)
      expect(body.error.code).toBe(-32022)
      expect(body.error.data.supported).toEqual(['2025-11-25'])
      expect(body.error.data.requested).toBe('2026-07-28')
    } finally {
      handler.dispose()
    }
  })

  test('surfaces missing required _meta as 400 with the JSON-RPC error body', async () => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...statelessHeaders('tools/list'),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/list',
            params: {
              _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
            },
          }),
        }),
      )

      expect(response.status).toBe(400)
      const body = (await response.json()) as { error: { code: number; message: string } }
      expect(body.error.code).toBe(-32602)
      expect(body.error.message).toContain('clientCapabilities')
    } finally {
      handler.dispose()
    }
  })

  test('a tool error still comes back as 200 on the SSE stream', async () => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(
        statelessRequest('tools/call', { name: 'nope', arguments: {} }, 9),
      )
      expect(response.status).toBe(200)
      const messages = await readSSEData(response)
      const errorCode = (messages[0]?.error as { code: number } | undefined)?.code
      expect(errorCode).toBe(-32602)
    } finally {
      handler.dispose()
    }
  })

  test('a tool named like a _meta key does not buy itself a 400', async () => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(
        statelessRequest('tools/call', { name: 'io.modelcontextprotocol/x', arguments: {} }, 11),
      )
      expect(response.status).toBe(200)
      const messages = await readSSEData(response)
      const errorCode = (messages[0]?.error as { code: number } | undefined)?.code
      expect(errorCode).toBe(-32602)
    } finally {
      handler.dispose()
    }
  })

  test('GET is 405 for 2026-07-28', async () => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'MCP-Protocol-Version': '2026-07-28',
          },
        }),
      )
      expect(response.status).toBe(405)
    } finally {
      handler.dispose()
    }
  })

  test('DELETE is 405 for 2026-07-28', async () => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'DELETE',
          headers: { 'MCP-Protocol-Version': '2026-07-28' },
        }),
      )
      expect(response.status).toBe(405)
    } finally {
      handler.dispose()
    }
  })

  test('leaves the 2025-11-25 session path alone', async () => {
    const handler = createHandler()
    try {
      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'test-client', version: '1.0.0' },
            },
          }),
        }),
      )
      expect(response.status).toBe(200)
      expect(response.headers.get('Mcp-Session-Id')).not.toBeNull()
    } finally {
      handler.dispose()
    }
  })
})
