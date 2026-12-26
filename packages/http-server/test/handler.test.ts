import { META_CLIENT_CAPABILITIES, META_PROTOCOL_VERSION } from '@mokei/context-protocol'
import { ContextServer, createTaskManager, type ServerConfig } from '@mokei/context-server'
import { describe, expect, test } from 'vitest'

import { createHTTPHandler, type HTTPHandler, type HTTPHandlerParams } from '../src/handler.js'
import { statelessHeaders } from './mcp-headers.js'

const SERVER_CONFIG: ServerConfig = {
  name: 'test-server',
  version: '1.0.0',
  protocolVersions: ['2025-11-25'],
  tools: {
    echo: {
      description: 'Echo input',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
      },
      handler: async ({ input: args }) => ({
        content: [{ type: 'text', text: (args as { text: string }).text }],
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

function initializeRequest(sessionID?: string): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (sessionID != null) {
    headers['Mcp-Session-Id'] = sessionID
  }
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers,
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
  })
}

function initializedNotification(sessionID: string): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Mcp-Session-Id': sessionID,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }),
  })
}

function toolCallRequest(sessionID: string, text: string, requestID = 2): Request {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': sessionID,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestID,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text } },
    }),
  })
}

function parseSSEEvents(text: string): Array<{ id?: string; data: string }> {
  const events: Array<{ id?: string; data: string }> = []
  const blocks = text.split('\n\n').filter((b) => b.trim() !== '')
  for (const block of blocks) {
    const lines = block.split('\n')
    let id: string | undefined
    let data = ''
    for (const line of lines) {
      if (line.startsWith('id: ')) {
        id = line.slice(4)
      } else if (line.startsWith('data: ')) {
        data = line.slice(6)
      }
    }
    events.push({ id, data })
  }
  return events
}

async function initializeSession(handler: HTTPHandler): Promise<string> {
  const response = await handler.handleRequest(initializeRequest())
  const sessionID = response.headers.get('Mcp-Session-Id')
  if (sessionID == null) {
    throw new Error('No session ID in response')
  }
  await handler.handleRequest(initializedNotification(sessionID))
  return sessionID
}

describe('createHTTPHandler', () => {
  test('threads supplied auth to a stateless server and ignores identity headers', async () => {
    const received: Array<unknown> = []
    const manager = createTaskManager()
    const handler = createHTTPHandler({
      tasks: manager,
      createServer: ({ transport, auth, tasks }) => {
        received.push({ auth, tasks })
        return new ContextServer({ ...SERVER_CONFIG, protocolVersions: ['2026-07-28'], transport })
      },
    })
    const makeRequest = () =>
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Id': 'attacker',
          ...statelessHeaders('server/discover'),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'server/discover',
          params: {
            _meta: {
              [META_PROTOCOL_VERSION]: '2026-07-28',
              [META_CLIENT_CAPABILITIES]: {},
            },
          },
        }),
      })
    try {
      const auth = { issuer: 'https://issuer.example', subject: 'alice', scopes: ['read'] }
      await handler.handleRequest(makeRequest(), { auth })
      await handler.handleRequest(makeRequest())
      expect(received).toEqual([
        { auth, tasks: manager },
        { auth: undefined, tasks: manager },
      ])
    } finally {
      await handler.dispose()
      await manager.dispose()
    }
  })

  test('POST initialize returns 200 with JSON response and Mcp-Session-Id header', async () => {
    const handler = createHandler()

    try {
      const response = await handler.handleRequest(initializeRequest())

      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('application/json')

      const sessionID = response.headers.get('Mcp-Session-Id')
      expect(sessionID).toBeTruthy()

      const body = await response.json()
      expect(body.jsonrpc).toBe('2.0')
      expect(body.id).toBe(1)
      expect(body.result.protocolVersion).toBe('2025-11-25')
      expect(body.result.serverInfo).toEqual({ name: 'test-server', version: '1.0.0' })
      expect(body.result.capabilities).toBeDefined()
    } finally {
      handler.dispose()
    }
  })

  test('POST initialized notification returns 202', async () => {
    const handler = createHandler()

    try {
      const sessionID = await initializeSession(handler)
      const response = await handler.handleRequest(initializedNotification(sessionID))

      expect(response.status).toBe(202)
    } finally {
      handler.dispose()
    }
  })

  test.each([
    ['', 'Invalid JSON'],
    ['{"jsonrpc":', 'Invalid JSON'],
    ['['.repeat(100_000), 'Invalid JSON'],
    [`${'{"a":'.repeat(200)}1${'}'.repeat(200)}`, 'Invalid JSON'],
    ['null', 'Invalid message'],
    ['5', 'Invalid message'],
    ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', 'Invalid message'],
    ['{"jsonrpc":"2.0","id":null,"method":"ping"}', 'Invalid message'],
    ['{"jsonrpc":"2.0","id":{},"method":"ping"}', 'Invalid message'],
  ])('POST with a body that is not a message returns 400 (%#)', async (body, text) => {
    const handler = createHandler()
    try {
      const sessionID = await initializeSession(handler)
      const headers = { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionID }
      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', { method: 'POST', headers, body }),
      )
      expect(response.status).toBe(400)
      expect(await response.text()).toBe(text)
    } finally {
      await handler.dispose()
    }
  })

  test.each(['null', '5', '[]', '{"_meta":5}', '{"name":"echo","arguments":5}'])(
    'POST tools/call with params %s is answered with an error',
    async (params) => {
      const handler = createHandler()
      try {
        const sessionID = await initializeSession(handler)
        const response = await handler.handleRequest(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionID },
            body: `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":${params}}`,
          }),
        )
        expect(await response.text()).toMatch(/"id":2,"error":\{"code":-3260[02],/)
      } finally {
        await handler.dispose()
      }
    },
  )

  test('POST initialize without an ID returns 400 and opens no session', async () => {
    const handler = createHandler({ maxSessions: 1 })
    try {
      const response = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"jsonrpc":"2.0","method":"initialize","params":{}}',
        }),
      )
      expect(response.status).toBe(400)
      expect((await handler.handleRequest(initializeRequest())).status).toBe(200)
    } finally {
      await handler.dispose()
    }
  })

  test('POST body over maxBodyBytes returns 413', async () => {
    const handler = createHandler({ maxBodyBytes: 200 })

    try {
      const request = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { padding: 'x'.repeat(1000) },
        }),
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(413)
    } finally {
      handler.dispose()
    }
  })

  test('POST body within maxBodyBytes is processed normally', async () => {
    const handler = createHandler({ maxBodyBytes: 4096 })

    try {
      const response = await handler.handleRequest(initializeRequest())
      expect(response.status).toBe(200)
      expect(response.headers.get('Mcp-Session-Id')).toBeTruthy()
    } finally {
      handler.dispose()
    }
  })

  test('POST with disallowed Origin returns 403', async () => {
    const handler = createHandler({ allowedOrigins: ['https://allowed.example.com'] })

    try {
      const request = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.com',
        },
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
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(403)
    } finally {
      handler.dispose()
    }
  })

  test('POST with allowed Origin succeeds', async () => {
    const handler = createHandler({ allowedOrigins: ['https://allowed.example.com'] })

    try {
      const request = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Origin: 'https://allowed.example.com',
        },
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
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(200)
    } finally {
      handler.dispose()
    }
  })

  test('POST with no Origin header returns 403 when allowlist configured', async () => {
    const handler = createHandler({ allowedOrigins: ['https://allowed.example.com'] })

    try {
      const response = await handler.handleRequest(initializeRequest())
      expect(response.status).toBe(403)
    } finally {
      handler.dispose()
    }
  })

  test('POST with unknown Mcp-Session-Id returns 404', async () => {
    const handler = createHandler()

    try {
      const request = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'nonexistent-session',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(404)
    } finally {
      handler.dispose()
    }
  })

  test('POST tool call returns SSE response with result', async () => {
    const handler = createHandler()

    try {
      const sessionID = await initializeSession(handler)
      const response = await handler.handleRequest(toolCallRequest(sessionID, 'hello world'))

      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('text/event-stream')

      const text = await response.text()
      const events = parseSSEEvents(text)

      expect(events.length).toBeGreaterThanOrEqual(2)

      const dataEvent = events.find((e) => e.data !== '')
      expect(dataEvent).toBeDefined()

      const result = JSON.parse(dataEvent?.data ?? '')
      expect(result.jsonrpc).toBe('2.0')
      expect(result.id).toBe(2)
      expect(result.result.content).toEqual([{ type: 'text', text: 'hello world' }])
    } finally {
      handler.dispose()
    }
  })

  test('GET with session ID returns SSE stream', async () => {
    const handler = createHandler()

    try {
      const sessionID = await initializeSession(handler)

      const request = new Request('http://localhost/mcp', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sessionID,
        },
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('text/event-stream')

      expect(response.body).toBeTruthy()
    } finally {
      handler.dispose()
    }
  })

  test('GET without Mcp-Session-Id returns 400', async () => {
    const handler = createHandler()

    try {
      const request = new Request('http://localhost/mcp', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
        },
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(400)
    } finally {
      handler.dispose()
    }
  })

  test('GET with unknown session ID returns 404', async () => {
    const handler = createHandler()

    try {
      const request = new Request('http://localhost/mcp', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Mcp-Session-Id': 'nonexistent',
        },
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(404)
    } finally {
      handler.dispose()
    }
  })

  test('DELETE with session ID returns 200 and subsequent requests return 404', async () => {
    const handler = createHandler()

    try {
      const sessionID = await initializeSession(handler)

      const deleteRequest = new Request('http://localhost/mcp', {
        method: 'DELETE',
        headers: {
          'Mcp-Session-Id': sessionID,
        },
      })

      const deleteResponse = await handler.handleRequest(deleteRequest)
      expect(deleteResponse.status).toBe(204)

      const postRequest = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': sessionID,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      })

      const postResponse = await handler.handleRequest(postRequest)
      expect(postResponse.status).toBe(404)
    } finally {
      handler.dispose()
    }
  })

  test('DELETE with disallowed Origin returns 403', async () => {
    const handler = createHandler({ allowedOrigins: ['https://allowed.example.com'] })

    try {
      const initRes = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Origin: 'https://allowed.example.com',
          },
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
      const sessionID = initRes.headers.get('Mcp-Session-Id')
      if (sessionID == null) {
        throw new Error('No session ID in response')
      }

      await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://allowed.example.com',
            'Mcp-Session-Id': sessionID,
          },
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        }),
      )

      const request = new Request('http://localhost/mcp', {
        method: 'DELETE',
        headers: {
          'Mcp-Session-Id': sessionID,
          Origin: 'https://evil.example.com',
        },
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(403)
    } finally {
      handler.dispose()
    }
  })

  test('DELETE without session ID returns 400', async () => {
    const handler = createHandler()

    try {
      const request = new Request('http://localhost/mcp', {
        method: 'DELETE',
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(400)
    } finally {
      handler.dispose()
    }
  })

  test('resumability: GET with Last-Event-ID replays buffered events', async () => {
    const handler = createHandler({ replayBufferSize: 100 })

    try {
      const sessionID = await initializeSession(handler)

      const getRequest1 = new Request('http://localhost/mcp', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sessionID,
        },
      })

      const getResponse1 = await handler.handleRequest(getRequest1)
      expect(getResponse1.status).toBe(200)

      expect(getResponse1.body).toBeTruthy()
      // biome-ignore lint/style/noNonNullAssertion: asserted above
      const reader = getResponse1.body!.getReader()
      const decoder = new TextDecoder()

      const { value: primingChunk } = await reader.read()
      const primingText = decoder.decode(primingChunk)
      const primingEvent = parseSSEEvents(primingText)
      expect(primingEvent.length).toBeGreaterThanOrEqual(1)

      const lastEventID = primingEvent[0]?.id
      expect(lastEventID).toBeTruthy()

      await reader.cancel()

      const getRequest2 = new Request('http://localhost/mcp', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sessionID,
          'Last-Event-ID': lastEventID ?? '',
        },
      })

      const getResponse2 = await handler.handleRequest(getRequest2)
      expect(getResponse2.status).toBe(200)
      expect(getResponse2.headers.get('Content-Type')).toBe('text/event-stream')

      expect(getResponse2.body).toBeTruthy()
    } finally {
      handler.dispose()
    }
  })

  test('default config allows localhost origins and rejects foreign origins', async () => {
    const handler = createHandler()
    try {
      const ok = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        }),
      )
      expect(ok.status).not.toBe(403)

      const blocked = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        }),
      )
      expect(blocked.status).toBe(403)
    } finally {
      handler.dispose()
    }
  })

  test('missing Origin rejected when an allowlist is configured', async () => {
    const handler = createHandler({ allowedOrigins: ['https://app.example'] })
    try {
      const res = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        }),
      )
      expect(res.status).toBe(403)
    } finally {
      handler.dispose()
    }
  })

  test('wildcard opts out of origin validation', async () => {
    const handler = createHandler({ allowedOrigins: ['*'] })
    try {
      const res = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { Origin: 'https://anything.example', 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        }),
      )
      expect(res.status).not.toBe(403)
    } finally {
      handler.dispose()
    }
  })

  test('rejects unsupported MCP-Protocol-Version header with 400', async () => {
    const handler = createHandler()

    try {
      const sessionID = await initializeSession(handler)

      const request = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://localhost',
          'Mcp-Session-Id': sessionID,
          'MCP-Protocol-Version': '1999-01-01',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(400)
    } finally {
      handler.dispose()
    }
  })

  test('absent MCP-Protocol-Version header is allowed', async () => {
    const handler = createHandler()

    try {
      const sessionID = await initializeSession(handler)

      const request = new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': sessionID,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(202)
    } finally {
      handler.dispose()
    }
  })

  test('rejects unsupported MCP-Protocol-Version header on GET with 400', async () => {
    const handler = createHandler()

    try {
      const sessionID = await initializeSession(handler)

      const request = new Request('http://localhost/mcp', {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          Origin: 'http://localhost',
          'Mcp-Session-Id': sessionID,
          'MCP-Protocol-Version': '1999-01-01',
        },
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(400)
    } finally {
      handler.dispose()
    }
  })

  test('unsupported HTTP method returns 405', async () => {
    const handler = createHandler()

    try {
      const request = new Request('http://localhost/mcp', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      })

      const response = await handler.handleRequest(request)
      expect(response.status).toBe(405)
    } finally {
      handler.dispose()
    }
  })

  test('GET resumption replays events emitted on a POST stream', async () => {
    const handler = createHandler({ replayBufferSize: 100 })

    try {
      const sessionID = await initializeSession(handler)

      const postResponse = await handler.handleRequest(toolCallRequest(sessionID, 'cross-stream'))
      expect(postResponse.status).toBe(200)

      const postText = await postResponse.text()
      const postEvents = parseSSEEvents(postText)

      expect(postEvents.length).toBeGreaterThanOrEqual(2)

      const primingEventID = postEvents[0]?.id ?? ''
      expect(primingEventID).toMatch(/^post-/)

      const resultEvent = postEvents.find((e) => e.data !== '')
      expect(resultEvent).toBeDefined()
      const resultData = resultEvent?.data ?? ''
      const resultEventID = resultEvent?.id ?? ''
      expect(resultEventID).toMatch(/^post-/)

      const getResponse = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'Mcp-Session-Id': sessionID,
            'Last-Event-ID': primingEventID,
          },
        }),
      )
      expect(getResponse.status).toBe(200)

      // biome-ignore lint/style/noNonNullAssertion: asserted status above
      const getReader = getResponse.body!.getReader()
      const decoder = new TextDecoder()

      const { value: primingChunk } = await getReader.read()

      await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'Mcp-Session-Id': sessionID,
          },
        }),
      )

      const chunks: Array<Uint8Array> = [primingChunk ?? new Uint8Array()]
      while (true) {
        const { value, done } = await getReader.read()
        if (done) break
        chunks.push(value)
      }

      const allGetText = chunks.map((c) => decoder.decode(c)).join('')
      const getEvents = parseSSEEvents(allGetText)

      const replayed = getEvents.find((e) => e.data === resultData)
      expect(replayed).toBeDefined()
      expect(replayed?.id).toBe(resultEventID)
    } finally {
      handler.dispose()
    }
  })

  test('GET resumption replaying more events than the stream buffer does not deadlock', async () => {
    const handler = createHandler({ replayBufferSize: 100 })

    try {
      const sessionID = await initializeSession(handler)

      for (let i = 0; i < 24; i++) {
        const res = await handler.handleRequest(toolCallRequest(sessionID, `evt-${i}`, i + 2))
        await res.text()
      }

      const getPromise = handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'Mcp-Session-Id': sessionID,
            'Last-Event-ID': 'bogus-0',
          },
        }),
      )
      getPromise.catch(() => {})

      const timeout = new Promise<'timeout'>((resolve) =>
        setTimeout(() => resolve('timeout'), 1000),
      )
      const outcome = await Promise.race([getPromise.then((res) => res.status), timeout])
      expect(outcome).toBe(200)
    } finally {
      handler.dispose()
    }
  })

  test('GET resumption with an unknown Last-Event-ID replays all buffered events', async () => {
    const handler = createHandler({ replayBufferSize: 100 })

    try {
      const sessionID = await initializeSession(handler)

      const postResponse = await handler.handleRequest(toolCallRequest(sessionID, 'fallback'))
      expect(postResponse.status).toBe(200)
      const postEvents = parseSSEEvents(await postResponse.text())
      const resultData = postEvents.find((e) => e.data !== '')?.data ?? ''
      expect(resultData).not.toBe('')

      const getResponse = await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            'Mcp-Session-Id': sessionID,
            'Last-Event-ID': 'post-99999-1',
          },
        }),
      )
      expect(getResponse.status).toBe(200)

      // biome-ignore lint/style/noNonNullAssertion: asserted status above
      const getReader = getResponse.body!.getReader()
      const decoder = new TextDecoder()
      const { value: primingChunk } = await getReader.read()

      await handler.handleRequest(
        new Request('http://localhost/mcp', {
          method: 'GET',
          headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sessionID },
        }),
      )

      const chunks: Array<Uint8Array> = [primingChunk ?? new Uint8Array()]
      while (true) {
        const { value, done } = await getReader.read()
        if (done) break
        chunks.push(value)
      }

      const getEvents = parseSSEEvents(chunks.map((c) => decoder.decode(c)).join(''))
      const replayed = getEvents.find((e) => e.data === resultData)
      expect(replayed).toBeDefined()
    } finally {
      handler.dispose()
    }
  })
})
