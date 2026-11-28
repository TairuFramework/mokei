import { DirectTransports, type TransportType } from '@enkaku/transport'
import type {
  CallToolResult,
  ClientMessage,
  ClientRequest,
  CreateMessageRequest,
  CreateMessageResult,
  ElicitRequest,
  ElicitResult,
  InitializeRequest,
  InitializeResult,
  InputRequiredResult,
  Log,
  ProtocolVersion,
  Root,
  ServerMessage,
  ServerRequest,
} from '@mokei/context-protocol'
import {
  INVALID_PARAMS,
  INVALID_REQUEST,
  isInputRequiredResult,
  METHOD_NOT_FOUND,
  MOKEI_VERSION,
  PROTOCOLS,
} from '@mokei/context-protocol'
import { createValidator } from '@sozai/schema'
import { describe, expect, expectTypeOf, test, vi } from 'vitest'

import { DEFAULT_INITIALIZE_PARAMS } from '../src/client.js'
import {
  CapabilityNotDeclaredError,
  type ClientParams,
  ContextClient,
  InputRequiredNotSupportedError,
  InputRequiredRoundsExceededError,
  InputRequiredTotalTimeoutError,
  ListMaxPagesError,
  MethodNotInRevisionError,
  MRTRNotSupportedError,
  StructuredContentValidationError,
  UnsupportedProtocolVersionError,
} from '../src/index.js'

// The mocked server's negotiated version in this handshake: every client built in this file
// is configured with `protocolVersion: '2025-11-25'`, and the client now declares exactly
// that (not `LATEST_PROTOCOL_VERSION`) in its initialize request, so the response must match.
const DEFAULT_INITIALIZE_RESULT: InitializeResult = {
  capabilities: {},
  protocolVersion: '2025-11-25',
  serverInfo: { name: 'Mokei', version: '0.1.0' },
}

async function handleServerInitialize(
  transport: TransportType<ClientMessage, ServerMessage>,
  result: InitializeResult = DEFAULT_INITIALIZE_RESULT,
): Promise<ClientMessage> {
  // Server receives initialize request
  const request = await transport.read()
  if (request.done) {
    throw new Error('Server did not receive initialize request')
  }
  // Server sends back initialize response
  transport.write({ jsonrpc: '2.0', id: 0, result })
  // Server receives `notifications/initialized`.
  await transport.read()
  // Return initialize request
  return request.value
}

type RunClientRequest<T> = (client: ContextClient) => Promise<T>

async function executeClientRequest<T>(
  runRequest: RunClientRequest<T>,
  expectedRequest: Omit<ClientRequest, 'jsonrpc' | 'id'>,
  result: unknown,
  expectedInitializeParams?: InitializeRequest['params'],
  initializeResult?: InitializeResult,
): Promise<T> {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const client = new ContextClient({ protocolVersion: '2025-11-25', transport: transports.client })

  client.initialize()
  const initRequest = await handleServerInitialize(transports.server, initializeResult)
  if (expectedInitializeParams != null) {
    expect(initRequest.params).toEqual(expectedInitializeParams)
  }

  const request = runRequest(client)
  const incomingRequest = await transports.server.read()
  expect(incomingRequest).toEqual({
    done: false,
    value: { jsonrpc: '2.0', id: 1, ...expectedRequest },
  })
  transports.server.write({ jsonrpc: '2.0', id: 1, result } as ServerMessage)

  return request
}

type Page = { result: Record<string, unknown> }

/**
 * Drives a client list call against a server that answers `pages` in order.
 * Returns the pending result plus the params of every request the server saw,
 * so a test can assert the cursor was threaded through.
 */
async function runListWalk<T>(
  runRequest: (client: ContextClient) => Promise<T>,
  pages: Array<Page>,
  clientParams: Omit<ClientParams, 'transport'> = { protocolVersion: '2025-11-25' },
): Promise<{ result: Promise<T>; requests: Array<Record<string, unknown>> }> {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const client = new ContextClient({ ...clientParams, transport: transports.client })

  client.initialize()
  await handleServerInitialize(transports.server, {
    ...DEFAULT_INITIALIZE_RESULT,
    capabilities: { tools: {} },
  })

  const result = runRequest(client)
  const requests: Array<Record<string, unknown>> = []

  for (const page of pages) {
    const incoming = await transports.server.read()
    if (incoming.done) {
      break
    }
    const request = incoming.value as { id: number; params: Record<string, unknown> }
    requests.push(request.params)
    transports.server.write({
      jsonrpc: '2.0',
      id: request.id,
      result: page.result,
    } as ServerMessage)
  }

  return { result, requests }
}

async function expectClientResponse(
  params: Omit<ClientParams, 'transport'>,
  request: Omit<ServerRequest, 'jsonrpc' | 'id'>,
  response: Record<string, unknown>,
  expectedInitializeParams?: Partial<InitializeRequest['params']>,
): Promise<void> {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const client = new ContextClient({ ...params, transport: transports.client })

  client.initialize()
  const initRequest = await handleServerInitialize(transports.server)
  if (expectedInitializeParams != null) {
    expect(initRequest.params).toEqual({
      ...DEFAULT_INITIALIZE_PARAMS,
      ...expectedInitializeParams,
    })
  }

  transports.server.write({ jsonrpc: '2.0' as const, id: 1, ...request } as ServerRequest)
  await expect(transports.server.read()).resolves.toEqual({
    done: false,
    value: { jsonrpc: '2.0', id: 1, ...response },
  })

  await transports.dispose()
}

/**
 * Sentinel a `respond` function returns to withhold a response entirely: the harness still
 * records the request in `sent`, but writes nothing back, so a bounded read waiting on it hits
 * its own timeout instead of resolving. Used to exercise the `'auto'` probe-timeout fallback
 * without blocking inside `respond` itself.
 */
const WITHHOLD = Symbol('WITHHOLD')

type Respond = (message: ClientRequest) => Record<string, unknown> | typeof WITHHOLD | undefined

/**
 * What the harness answers a setup-time `server/discover` with when `respond` declines to.
 *
 * A revision with no handshake still opens with one bounded round trip (`ContextClient`'s
 * `#setupDiscover`), so a harness that left it unanswered would stall every such client in setup
 * rather than exercising whatever the test is about -- the exact counterpart of the `initialize`
 * answer below it. Declares no capabilities: a test that needs one gated open says so through
 * `respond`, and a permissive default would let a broken gate pass unnoticed.
 */
/** An MRTR input request embedded in an `input_required` result, used across the tests below. */
const ROOTS_INPUT_REQUEST = { method: 'roots/list', params: {} }

const DEFAULT_DISCOVER_RESULT = {
  resultType: 'complete',
  supportedVersions: ['2026-07-28'],
  capabilities: {},
  ttlMs: 0,
  cacheScope: 'private',
}

/**
 * Drives a client against a scripted server: `respond` returns the result for each request
 * the server receives, `undefined` to answer with `{}` (or, for `server/discover`,
 * {@link DEFAULT_DISCOVER_RESULT}), or `WITHHOLD` to record the request and never answer it.
 * `sent` records every outbound message in order, and `transports` is exposed so a test can also
 * push server-initiated frames the scripted loop never sends.
 */
function createTestClient(params: Omit<ClientParams, 'transport'> & { respond?: Respond }): {
  client: ContextClient
  sent: Array<ClientRequest>
  transports: DirectTransports<ServerMessage, ClientMessage>
} {
  const { respond, ...clientParams } = params
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const client = new ContextClient({ ...clientParams, transport: transports.client })
  const sent: Array<ClientRequest> = []
  void (async () => {
    while (true) {
      const incoming = await transports.server.read()
      if (incoming.done) {
        return
      }
      const message = incoming.value as ClientRequest
      sent.push(message)
      if (message.id == null) {
        continue
      }
      if (message.method === 'initialize') {
        transports.server.write({
          jsonrpc: '2.0',
          id: message.id,
          result: DEFAULT_INITIALIZE_RESULT,
        } as ServerMessage)
        continue
      }
      const answer = respond?.(message)
      if (answer === WITHHOLD) {
        continue
      }
      if (answer === undefined) {
        const result = message.method === 'server/discover' ? DEFAULT_DISCOVER_RESULT : {}
        transports.server.write({ jsonrpc: '2.0', id: message.id, result } as ServerMessage)
      } else if ('error' in answer) {
        transports.server.write({ jsonrpc: '2.0', id: message.id, ...answer } as ServerMessage)
      } else {
        transports.server.write({ jsonrpc: '2.0', id: message.id, result: answer } as ServerMessage)
      }
    }
  })()
  return { client, sent, transports }
}

describe('ContextClient', () => {
  test('supports initialization lifecycle', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()

    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    const initializedPromise = client.initialize()

    const initializedEvent = client.events.once('initialized')

    await expect(handleServerInitialize(transports.server)).resolves.toEqual({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        capabilities: {},
        clientInfo: {
          name: 'Mokei',
          version: MOKEI_VERSION,
        },
        protocolVersion: '2025-11-25',
      },
    })

    await expect(initializedEvent).resolves.toEqual(DEFAULT_INITIALIZE_RESULT)
    await expect(initializedPromise).resolves.toEqual(DEFAULT_INITIALIZE_RESULT)
  })

  test('supports logs notifications', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })

    const logs: Array<Log> = []
    client.events.on('log', (log) => {
      logs.push(log)
    })

    client.initialize()
    await handleServerInitialize(transports.server)

    await transports.server.write({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info', data: { message: 'test' } },
    })
    await transports.server.write({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'error', data: { message: 'test' } },
    })

    // Allow the client to process both notifications before disposing
    await new Promise((resolve) => setTimeout(resolve, 10))

    await transports.dispose()
    expect(logs).toEqual([
      { level: 'info', data: { message: 'test' } },
      { level: 'error', data: { message: 'test' } },
    ])
  })

  test('supports incoming roots list requests', async () => {
    const roots: Array<Root> = [{ name: 'test', uri: 'test://test' }]
    await expectClientResponse(
      { protocolVersion: '2025-11-25', listRoots: roots },
      { method: 'roots/list' },
      { result: { roots } },
      { capabilities: { roots: {} } },
    )
  })

  test('supports incoming sampling messages requests', async () => {
    const params: CreateMessageRequest['params'] = {
      messages: [{ role: 'user', content: { type: 'text', text: 'hello' } }],
      maxTokens: 100,
    }
    const result: CreateMessageResult = {
      role: 'assistant',
      model: 'foo',
      content: { type: 'text', text: 'test' },
    }
    const createMessage = vi.fn(() => result)

    await expectClientResponse(
      { protocolVersion: '2025-11-25', createMessage },
      { method: 'sampling/createMessage', params },
      { result },
      { capabilities: { sampling: {} } },
    )
    expect(createMessage).toHaveBeenCalledWith({ params, signal: expect.any(AbortSignal) })
  })

  test('supports incoming elicit requests', async () => {
    const params: ElicitRequest['params'] = {
      message: 'Run this test?',
      requestedSchema: {
        type: 'object',
        properties: { run: { type: 'string', enum: ['once', 'always'] } },
      },
    }
    const result: ElicitResult = {
      action: 'accept',
      content: { run: 'once' },
    }
    const elicit = vi.fn(() => result)

    await expectClientResponse(
      { protocolVersion: '2025-11-25', elicit },
      { method: 'elicitation/create', params },
      { result },
      { capabilities: { elicitation: {} } },
    )
    expect(elicit).toHaveBeenCalledWith({ params, signal: expect.any(AbortSignal) })
  })

  test('supports outgoing completion requests', async () => {
    const params = {
      ref: { type: 'ref/prompt', name: 'test' },
      argument: { name: 'test', value: 'one' },
    } as const
    const completion = { values: ['one', 'two'] }

    const request = executeClientRequest(
      (client) => client.complete(params),
      { method: 'completion/complete', params },
      { completion },
      undefined,
      { ...DEFAULT_INITIALIZE_RESULT, capabilities: { completions: {} } },
    )
    await expect(request).resolves.toEqual({ completion })
  })

  describe('supports outgoing prompt requests', () => {
    test('lists available prompts', async () => {
      const prompts = [
        { name: 'first', description: 'test', arguments: [{ name: 'topic' }] },
        { name: 'second', description: 'test' },
      ]
      const request = executeClientRequest(
        (client) => client.listPrompts(),
        { method: 'prompts/list', params: {} },
        { prompts },
      )
      await expect(request).resolves.toEqual({ prompts })
    })

    test('gets a prompt', async () => {
      const result = {
        messages: [{ role: 'assistant', content: { type: 'text', text: 'Hello World!' } }],
      }
      const request = executeClientRequest(
        (client) => client.getPrompt({ name: 'hello', arguments: { name: 'World' } }),
        {
          method: 'prompts/get',
          params: {
            name: 'hello',
            arguments: { name: 'World' },
          },
        },
        result,
      )
      await expect(request).resolves.toEqual(result)
    })
  })

  describe('supports outgoing resource requests', () => {
    test('lists available resources', async () => {
      const resources = [
        { name: 'foo', uri: 'test://foo' },
        { name: 'bar', uri: 'test://bar' },
      ]
      const request = executeClientRequest(
        (client) => client.listResources(),
        { method: 'resources/list', params: {} },
        { resources },
      )
      await expect(request).resolves.toEqual({ resources })
    })

    test('lists available resource templates', async () => {
      const resourceTemplates = [
        { name: 'foo', uriTemplate: 'test://foo/{name}' },
        { name: 'bar', uriTemplate: 'test://bar/{name}' },
      ]
      const request = executeClientRequest(
        (client) => client.listResourceTemplates(),
        { method: 'resources/templates/list', params: {} },
        { resourceTemplates },
      )
      await expect(request).resolves.toEqual({ resourceTemplates })
    })

    test('reads a resource', async () => {
      const result = { contents: [{ uri: 'test://foo', text: 'test resource' }] }
      const request = executeClientRequest(
        (client) => client.readResource({ uri: 'test://foo' }),
        { method: 'resources/read', params: { uri: 'test://foo' } },
        result,
      )
      await expect(request).resolves.toEqual(result)
    })
  })

  describe('supports outgoing tool requests', () => {
    test('lists available tools', async () => {
      const tools = [
        { name: 'first', description: 'test', inputSchema: { type: 'object' } },
        { name: 'second', description: 'test', inputSchema: { type: 'object' } },
      ]
      const request = executeClientRequest(
        (client) => client.listTools(),
        { method: 'tools/list', params: {} },
        { tools },
        undefined,
        { ...DEFAULT_INITIALIZE_RESULT, capabilities: { tools: {} } },
      )
      await expect(request).resolves.toEqual({ tools })
    })

    test('calls a tool', async () => {
      const result: CallToolResult = {
        content: [{ type: 'text', text: 'hello World' }],
      }
      const request = executeClientRequest(
        (client) => client.callTool({ name: 'hello', arguments: { name: 'World' } }),
        {
          method: 'tools/call',
          params: {
            name: 'hello',
            arguments: { name: 'World' },
          },
        },
        result,
      )
      await expect(request).resolves.toEqual(result)
    })
  })
})

describe('initialize hardening', () => {
  test('times out when the server never responds', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
      setupTimeout: 50,
    })
    // Drain the client's initialize request but never reply.
    void transports.server.read()
    await expect(client.initialize()).rejects.toThrow(/within 50ms/)
    await transports.dispose()
  })

  test('throws an RPCError when the server returns an error response', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    void (async () => {
      const req = await transports.server.read()
      const id = (req.value as { id: number }).id
      await transports.server.write({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'boom' },
      } as ServerMessage)
    })()
    await expect(client.initialize()).rejects.toMatchObject({ message: 'boom' })
    await transports.dispose()
  })

  test('tolerates a notification arriving before the initialize response', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    void (async () => {
      const req = await transports.server.read()
      const id = (req.value as { id: number }).id
      await transports.server.write({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'info', data: 'hi' },
      } as ServerMessage)
      await transports.server.write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          serverInfo: { name: 's', version: '1' },
        },
      } as ServerMessage)
    })()
    const result = await client.initialize()
    expect(result.serverInfo.name).toBe('s')
    await transports.dispose()
  })

  // `#setupBuffer` used to have only one reader -- `#readUntil()`'s own loop, called at most
  // twice per connection (probe, handshake) and never again once setup finishes. A notification that arrives during that window and doesn't match either setup
  // read's predicate (as here: it has no `id` at all) used to sit in `#setupBuffer` forever,
  // never reaching `_handleMessage`/the notification stream. This asserts the opposite: once the
  // client is ready, a reader attached to `client.notifications` still receives it.
  test('delivers a notification that arrives during setup to the notification stream once ready', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    void (async () => {
      const req = await transports.server.read()
      const id = (req.value as { id: number }).id
      await transports.server.write({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'info', data: 'buffered during setup' },
      } as ServerMessage)
      await transports.server.write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          serverInfo: { name: 's', version: '1' },
        },
      } as ServerMessage)
    })()
    // Attach the reader before the handshake even starts, so `#hasNotificationReader` is true
    // by the time the buffered notification is drained -- this test is about delivery through
    // the buffer, not about the separate reader-attach-timing behaviour of `#notificationBuffer`.
    const reader = client.notifications.getReader()
    await client.initialize()
    const { done, value } = await reader.read()
    expect(done).toBe(false)
    expect(value).toEqual({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info', data: 'buffered during setup' },
    })
    await reader.cancel()
    await transports.dispose()
  })

  // `#ready` is `lazy()`, so a setup rejection is cached for the client's lifetime: every later
  // call gets the same error and no read loop ever starts. Leaving the transport open there
  // strands it -- for stdio, that is the server child process.
  test('disposes the transport when setup fails after the probe falls back', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({ protocolVersion: 'auto', transport: transports.client })
    // Errors on `server/discover` (so the probe falls back) and on `initialize` too.
    void (async () => {
      while (true) {
        const incoming = await transports.server.read()
        if (incoming.done) {
          return
        }
        const message = incoming.value as ClientRequest
        if (message.id == null) {
          continue
        }
        transports.server.write({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: METHOD_NOT_FOUND, message: `no ${message.method}` },
        } as ServerMessage)
      }
    })()

    await expect(client.listPrompts()).rejects.toMatchObject({ message: 'no initialize' })
    await expect(
      Promise.race([
        client.disposed.then(() => 'disposed'),
        new Promise((resolve) => setTimeout(() => resolve('still open'), 100)),
      ]),
    ).resolves.toBe('disposed')

    await transports.dispose()
  })

  test('emits closed when the transport ends', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    void (async () => {
      const req = await transports.server.read()
      const id = (req.value as { id: number }).id
      await transports.server.write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          serverInfo: { name: 's', version: '1' },
        },
      } as ServerMessage)
    })()
    await client.initialize()
    const closed = client.events.once('closed')
    await transports.dispose()
    await expect(closed).resolves.toEqual({ error: undefined })
  })
})

describe('capability gating', () => {
  test('listTools throws CapabilityNotDeclaredError when server declared no tools capability', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })

    void handleServerInitialize(transports.server) // capabilities: {} by default
    await client.initialize()

    await expect(client.listTools()).rejects.toThrow(CapabilityNotDeclaredError)

    await transports.dispose()
  })

  test('listTools succeeds when server declared tools capability', async () => {
    const initResult: InitializeResult = {
      ...DEFAULT_INITIALIZE_RESULT,
      capabilities: { tools: {} },
    }
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })

    void handleServerInitialize(transports.server, initResult)
    await client.initialize()

    const request = client.listTools()
    const incoming = await transports.server.read()
    transports.server.write({
      jsonrpc: '2.0',
      id: (incoming.value as { id: number }).id,
      result: { tools: [] },
    } as ServerMessage)

    await expect(request).resolves.toEqual({ tools: [] })
    await transports.dispose()
  })

  test('roots/list returns METHOD_NOT_FOUND when client has no listRoots', async () => {
    await expectClientResponse(
      { protocolVersion: '2025-11-25' },
      { method: 'roots/list' },
      { error: { code: METHOD_NOT_FOUND, message: 'roots capability not supported' } },
    )
  })

  test('listTools resolves via lazy init when server declares tools capability (no explicit initialize)', async () => {
    const initResult: InitializeResult = {
      ...DEFAULT_INITIALIZE_RESULT,
      capabilities: { tools: {} },
    }
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })

    // Drive the server side: handle init then answer tools/list -- no client.initialize() call
    const serverTask = (async () => {
      await handleServerInitialize(transports.server, initResult)
      const incoming = await transports.server.read()
      transports.server.write({
        jsonrpc: '2.0',
        id: (incoming.value as { id: number }).id,
        result: { tools: [] },
      } as ServerMessage)
    })()

    await expect(client.listTools()).resolves.toEqual({ tools: [] })
    await serverTask
    await transports.dispose()
  })

  test('listTools rejects with CapabilityNotDeclaredError via lazy init when server declares no tools capability (no explicit initialize)', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })

    // Server declares no tools capability (default) -- no client.initialize() call
    void handleServerInitialize(transports.server)

    await expect(client.listTools()).rejects.toThrow(CapabilityNotDeclaredError)

    await transports.dispose()
  })
})

describe('list pagination', () => {
  const toolA = { name: 'a', inputSchema: { type: 'object' } }
  const toolB = { name: 'b', inputSchema: { type: 'object' } }
  const toolC = { name: 'c', inputSchema: { type: 'object' } }

  test('walks every page and returns one aggregate without nextCursor', async () => {
    const { result, requests } = await runListWalk(
      (client) => client.listTools(),
      [
        { result: { tools: [toolA], nextCursor: 'c1' } },
        { result: { tools: [toolB], nextCursor: 'c2' } },
        { result: { tools: [toolC] } },
      ],
    )

    await expect(result).resolves.toEqual({ tools: [toolA, toolB, toolC] })
    expect(requests).toEqual([{}, { cursor: 'c1' }, { cursor: 'c2' }])
  })

  test('an explicit cursor issues one request and preserves nextCursor', async () => {
    const { result, requests } = await runListWalk(
      (client) => client.listTools({ cursor: 'c1' }),
      [{ result: { tools: [toolB], nextCursor: 'c2' } }],
    )

    await expect(result).resolves.toEqual({ tools: [toolB], nextCursor: 'c2' })
    expect(requests).toEqual([{ cursor: 'c1' }])
  })

  test('throws ListMaxPagesError with partial results when the cap is exceeded', async () => {
    const { result } = await runListWalk(
      (client) => client.listTools({ maxPages: 2 }),
      [
        { result: { tools: [toolA], nextCursor: 'c1' } },
        { result: { tools: [toolB], nextCursor: 'c2' } },
      ],
    )

    await expect(result).rejects.toThrow(ListMaxPagesError)
    await result.catch((error: unknown) => {
      const listError = error as ListMaxPagesError
      expect(listError.method).toBe('tools/list')
      expect(listError.pages).toBe(2)
      expect(listError.cursor).toBe('c2')
      expect(listError.results).toEqual([toolA, toolB])
    })
  })

  test('a server echoing an unchanging cursor terminates at the cap', async () => {
    const page = { result: { tools: [toolA], nextCursor: 'same' } }
    const { result } = await runListWalk(
      (client) => client.listTools({ maxPages: 3 }),
      [page, page, page],
    )
    await expect(result).rejects.toThrow(ListMaxPagesError)
  })

  test('listMaxPages on ClientParams supplies the default cap', async () => {
    const page = { result: { tools: [toolA], nextCursor: 'same' } }
    const { result } = await runListWalk((client) => client.listTools(), [page], {
      protocolVersion: '2025-11-25',
      listMaxPages: 1,
    })
    await expect(result).rejects.toThrow(ListMaxPagesError)
  })

  test('an aborted signal rejects the walk in progress', async () => {
    const controller = new AbortController()
    const { result } = await runListWalk(
      (client) => client.listTools({ signal: controller.signal }),
      [{ result: { tools: [], nextCursor: 'c1' } }],
    )
    controller.abort()
    await expect(result).rejects.toThrow()
  })

  test('pagination and transport options never reach the wire', async () => {
    // maxPages/signal/timeout share one object with the request's params, so they must be
    // stripped before the params are sent: the peer sees the cursor and nothing else.
    const controller = new AbortController()
    const { result, requests } = await runListWalk(
      (client) =>
        client.listTools({ cursor: 'c1', maxPages: 5, signal: controller.signal, timeout: 30_000 }),
      [{ result: { tools: [toolA] } }],
    )

    await expect(result).resolves.toEqual({ tools: [toolA] })
    expect(requests).toEqual([{ cursor: 'c1' }])
  })

  test('listPrompts walks pages', async () => {
    const { result } = await runListWalk(
      (client) => client.listPrompts(),
      [
        { result: { prompts: [{ name: 'a' }], nextCursor: 'c1' } },
        { result: { prompts: [{ name: 'b' }] } },
      ],
    )
    await expect(result).resolves.toEqual({ prompts: [{ name: 'a' }, { name: 'b' }] })
  })

  test('listResources walks pages', async () => {
    const { result } = await runListWalk(
      (client) => client.listResources(),
      [
        { result: { resources: [{ name: 'a', uri: 'test://a' }], nextCursor: 'c1' } },
        { result: { resources: [{ name: 'b', uri: 'test://b' }] } },
      ],
    )
    await expect(result).resolves.toEqual({
      resources: [
        { name: 'a', uri: 'test://a' },
        { name: 'b', uri: 'test://b' },
      ],
    })
  })

  test('listResourceTemplates walks pages', async () => {
    const { result } = await runListWalk(
      (client) => client.listResourceTemplates(),
      [
        {
          result: {
            resourceTemplates: [{ name: 'a', uriTemplate: 'test://a/{x}' }],
            nextCursor: 'c1',
          },
        },
        { result: { resourceTemplates: [{ name: 'b', uriTemplate: 'test://b/{x}' }] } },
      ],
    )
    await expect(result).resolves.toEqual({
      resourceTemplates: [
        { name: 'a', uriTemplate: 'test://a/{x}' },
        { name: 'b', uriTemplate: 'test://b/{x}' },
      ],
    })
  })
})

describe('structuredContent validation', () => {
  const countSchema = {
    type: 'object',
    properties: { count: { type: 'number' } },
    required: ['count'],
  } as const

  async function listThenCall(
    toolResult: Record<string, unknown>,
    outputSchema: Record<string, unknown> | null | undefined = countSchema,
  ): Promise<{ call: Promise<CallToolResult> }> {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })

    client.initialize()
    await handleServerInitialize(transports.server, {
      ...DEFAULT_INITIALIZE_RESULT,
      capabilities: { tools: {} },
    })

    const listed = client.listTools()
    const listRequest = await transports.server.read()
    transports.server.write({
      jsonrpc: '2.0',
      id: (listRequest.value as { id: number }).id,
      result: {
        tools: [
          {
            name: 'counter',
            inputSchema: { type: 'object' },
            ...(outputSchema == null ? {} : { outputSchema }),
          },
        ],
      },
    } as ServerMessage)
    await listed

    const call = client.callTool({ name: 'counter', arguments: {} })
    const callRequest = await transports.server.read()
    transports.server.write({
      jsonrpc: '2.0',
      id: (callRequest.value as { id: number }).id,
      result: toolResult,
    } as ServerMessage)
    return { call }
  }

  test('passes a conforming structuredContent through', async () => {
    const { call } = await listThenCall({
      content: [{ type: 'text', text: '{"count":3}' }],
      structuredContent: { count: 3 },
    })
    await expect(call).resolves.toEqual({
      content: [{ type: 'text', text: '{"count":3}' }],
      structuredContent: { count: 3 },
    })
  })

  test('rejects a structuredContent that violates the advertised schema', async () => {
    const { call } = await listThenCall({ content: [], structuredContent: { count: 'three' } })
    await expect(call).rejects.toThrow(StructuredContentValidationError)
    await call.catch((error: unknown) => {
      const validationError = error as StructuredContentValidationError
      expect(validationError.toolName).toBe('counter')
      expect(validationError.issues.length).toBeGreaterThan(0)
    })
  })

  test('does not validate when the tool advertised no outputSchema', async () => {
    const { call } = await listThenCall(
      { content: [], structuredContent: { count: 'three' } },
      null,
    )
    await expect(call).resolves.toEqual({ content: [], structuredContent: { count: 'three' } })
  })

  test('does not validate when listTools was never called', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    client.initialize()
    await handleServerInitialize(transports.server, {
      ...DEFAULT_INITIALIZE_RESULT,
      capabilities: { tools: {} },
    })

    const call = client.callTool({ name: 'counter', arguments: {} })
    const request = await transports.server.read()
    transports.server.write({
      jsonrpc: '2.0',
      id: (request.value as { id: number }).id,
      result: { content: [], structuredContent: { count: 'three' } },
    } as ServerMessage)

    await expect(call).resolves.toEqual({ content: [], structuredContent: { count: 'three' } })
    await transports.dispose()
  })

  test('tools/list_changed clears the cache so a re-listed tool uses its new schema', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    client.initialize()
    await handleServerInitialize(transports.server, {
      ...DEFAULT_INITIALIZE_RESULT,
      capabilities: { tools: {} },
    })

    const listed = client.listTools()
    const listRequest = await transports.server.read()
    transports.server.write({
      jsonrpc: '2.0',
      id: (listRequest.value as { id: number }).id,
      result: {
        tools: [{ name: 'counter', inputSchema: { type: 'object' }, outputSchema: countSchema }],
      },
    } as ServerMessage)
    await listed

    transports.server.write({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
    } as ServerMessage)
    // Give the notification a turn to be handled before calling.
    await new Promise((resolve) => setTimeout(resolve, 0))

    const call = client.callTool({ name: 'counter', arguments: {} })
    const callRequest = await transports.server.read()
    transports.server.write({
      jsonrpc: '2.0',
      id: (callRequest.value as { id: number }).id,
      result: { content: [], structuredContent: { count: 'three' } },
    } as ServerMessage)

    // Cache cleared: the bad structuredContent passes because no schema is known.
    await expect(call).resolves.toEqual({ content: [], structuredContent: { count: 'three' } })
    await transports.dispose()
  })

  test('callTool transport options never reach the wire', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    client.initialize()
    await handleServerInitialize(transports.server, {
      ...DEFAULT_INITIALIZE_RESULT,
      capabilities: { tools: {} },
    })

    const controller = new AbortController()
    const call = client.callTool({
      name: 'counter',
      arguments: { n: 1 },
      signal: controller.signal,
      timeout: 30_000,
    })
    const request = await transports.server.read()
    const { id, params } = request.value as { id: number; params: unknown }

    // An AbortSignal left in the params would be serialised as a request param.
    expect(params).toEqual({ name: 'counter', arguments: { n: 1 } })

    transports.server.write({ jsonrpc: '2.0', id, result: { content: [] } } as ServerMessage)
    await expect(call).resolves.toEqual({ content: [] })
    await transports.dispose()
  })
})

describe('protocolVersion negotiation', () => {
  test('rejects an unsupported server protocolVersion and disposes', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    void (async () => {
      const req = await transports.server.read()
      const id = (req.value as { id: number }).id
      await transports.server.write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          serverInfo: { name: 's', version: '1' },
        },
      } as ServerMessage)
    })()
    await expect(client.initialize()).rejects.toBeInstanceOf(UnsupportedProtocolVersionError)
  })

  test('accepts 2025-11-25', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
    })
    void (async () => {
      await handleServerInitialize(transports.server, {
        protocolVersion: '2025-11-25',
        capabilities: {},
        serverInfo: { name: 's', version: '1' },
      })
    })()
    const result = await client.initialize()
    expect(result.protocolVersion).toBe('2025-11-25')
    await transports.dispose()
  })
})

/**
 * A `2026-07-28` client whose read loop is running, with the transports it runs on. That
 * revision has no handshake, so the only way to settle `#ready` -- and therefore start the read
 * loop a server-initiated frame needs -- is to make a request first. Setup opens with its own
 * bounded `server/discover`, which has to be answered before the caller's request appears.
 */
async function createReady20260728Transports(): Promise<
  DirectTransports<ServerMessage, ClientMessage>
> {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const client = new ContextClient({
    protocolVersion: '2026-07-28',
    transport: transports.client,
  })
  const listing = client.listPrompts()
  const discover = await transports.server.read()
  transports.server.write({
    jsonrpc: '2.0',
    id: (discover.value as ClientRequest).id,
    result: DEFAULT_DISCOVER_RESULT,
  } as ServerMessage)
  const incoming = await transports.server.read()
  transports.server.write({
    jsonrpc: '2.0',
    id: (incoming.value as ClientRequest).id,
    result: { resultType: 'complete', prompts: [] },
  } as ServerMessage)
  await listing
  return transports
}

describe('protocol version selection', () => {
  /** The `_meta` of the last request the harness recorded. */
  const lastMeta = (sent: Array<ClientRequest>): Record<string, unknown> => {
    const last = sent[sent.length - 1]
    if (last == null) {
      throw new Error('no request recorded')
    }
    return (last.params as { _meta: Record<string, unknown> })._meta
  }

  // `listPrompts` is deliberate: it is not capability-gated, so these tests exercise
  // decoration and handshake behaviour without depending on the discover-backed capability gate.
  test('2026-07-28 sends no initialize and decorates every request', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({ resultType: 'complete', prompts: [] }),
    })
    await client.listPrompts()
    // `server/discover` is setup's bounded liveness round trip, standing in for the handshake
    // this revision does not have -- never `initialize`.
    expect(sent.map((message) => message.method)).toEqual(['server/discover', 'prompts/list'])
    const params = sent[1]?.params as { _meta: Record<string, unknown> }
    expect(params._meta['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28')
    expect(params._meta['io.modelcontextprotocol/clientCapabilities']).toEqual({})
  })

  // `2026-07-28` removes `logging/setLevel`, so `ClientParams.logLevel` is the only way to ask
  // for logs -- it has to reach the request `_meta` the server reads it from.
  test('2026-07-28 carries a configured logLevel in every request _meta', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      logLevel: 'debug',
      respond: () => ({ resultType: 'complete', prompts: [] }),
    })
    await client.listPrompts()
    expect(lastMeta(sent)['io.modelcontextprotocol/logLevel']).toBe('debug')
  })

  test('2026-07-28 omits the logLevel _meta key when none is configured', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({ resultType: 'complete', prompts: [] }),
    })
    await client.listPrompts()
    expect(lastMeta(sent)).not.toHaveProperty('io.modelcontextprotocol/logLevel')
  })

  test('2025-11-25 still runs the handshake and sends no protocol _meta', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2025-11-25',
      respond: () => ({ prompts: [] }),
    })
    await client.listPrompts()
    expect(sent.map((message) => message.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'prompts/list',
    ])
    const params = sent[2]?.params as { _meta?: Record<string, unknown> } | undefined
    expect(params?._meta?.['io.modelcontextprotocol/protocolVersion']).toBeUndefined()
  })

  test('accepts sampling handlers on 2026-07-28, which fulfils them through MRTR', () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    expect(
      () =>
        new ContextClient({
          transport: transports.client,
          protocolVersion: '2026-07-28',
          createMessage: () => ({
            content: { type: 'text', text: '' },
            model: 'test',
            role: 'assistant',
          }),
        }),
    ).not.toThrow()
  })

  test('declares the sampling capability in _meta on 2026-07-28', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      createMessage: () => ({
        content: { type: 'text', text: '' },
        model: 'test',
        role: 'assistant',
      }),
      respond: () => ({ content: [], resultType: 'complete' }),
    })
    await client.callTool({ name: 'echo', arguments: {} })
    const call = sent.find((message) => message.method === 'tools/call')
    if (call == null) {
      throw new Error('tools/call was not sent')
    }
    expect(
      (call.params as Record<string, Record<string, Record<string, unknown>>>)._meta?.[
        'io.modelcontextprotocol/clientCapabilities'
      ],
    ).toEqual({ sampling: {} })
  })

  test('an unsupported protocolVersion string throws instead of probing', () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    expect(() => {
      new ContextClient({
        protocolVersion: '2024-01-01' as ProtocolVersion,
        transport: transports.client,
      })
    }).toThrow(UnsupportedProtocolVersionError)
  })

  // The refusal is derived from `serverMethods`, so it will fire for any future revision that
  // also drops the server-initiated requests. The message has to name that revision rather than
  // the one that happened to introduce the restriction.
  test('MRTRNotSupportedError names the revision it was raised for', () => {
    expect(
      new MRTRNotSupportedError({ handler: 'createMessage', version: '2025-11-25' }).message,
    ).toContain('2025-11-25')
  })

  test('auto-fulfils an input_required result through the configured handler', async () => {
    let round = 0
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      listRoots: [{ uri: 'file:///work', name: 'work' }],
      respond: (message) => {
        if (message.method !== 'tools/call') {
          return undefined
        }
        round += 1
        return round === 1
          ? {
              resultType: 'input_required',
              inputRequests: { ask: ROOTS_INPUT_REQUEST },
              requestState: 'state-1',
            }
          : { content: [{ type: 'text', text: 'done' }], resultType: 'complete' }
      },
    })
    const result = await client.callTool({ name: 'echo', arguments: {} })
    expect(result.content).toEqual([{ type: 'text', text: 'done' }])
    const calls = sent.filter((message) => message.method === 'tools/call')
    expect(calls).toHaveLength(2)
    const secondCall = calls[1]
    if (secondCall == null) {
      throw new Error('expected a second tools/call')
    }
    expect((secondCall.params as Record<string, unknown>).inputResponses).toEqual({
      ask: { roots: [{ uri: 'file:///work', name: 'work' }] },
    })
    expect((secondCall.params as Record<string, unknown>).requestState).toBe('state-1')
  })

  test('refuses an input_required result when no handler can fulfil it', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({
        resultType: 'input_required',
        inputRequests: { ask: ROOTS_INPUT_REQUEST },
      }),
    })
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow(
      InputRequiredNotSupportedError,
    )
  })

  test('refuses an input_required result when auto-fulfilment is off', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      inputRequired: { autoFulfill: false },
      listRoots: [],
      respond: () => ({
        resultType: 'input_required',
        inputRequests: { ask: ROOTS_INPUT_REQUEST },
      }),
    })
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow(
      InputRequiredNotSupportedError,
    )
  })

  // `2025-11-25` has no MRTR: `server.ts`'s handler-side gate throws if a handler suspends there,
  // but nothing stopped a nonconforming (or malicious) `2025-11-25` peer from sending the frame
  // anyway. Before the client-side gate, this drove MRTR rounds against an unvalidated
  // `createMessage` handler call -- the createMessage spy asserts that path is not reached.
  test('refuses an input_required result on 2025-11-25, which has no MRTR', async () => {
    const createMessage = vi.fn()
    const { client } = createTestClient({
      protocolVersion: '2025-11-25',
      createMessage,
      respond: (message) =>
        message.method === 'tools/call'
          ? {
              content: [],
              resultType: 'input_required',
              inputRequests: {
                ask: { method: 'sampling/createMessage', params: { maxTokens: 5 } },
              },
              requestState: 'st',
            }
          : undefined,
    })
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow(
      InputRequiredNotSupportedError,
    )
    expect(createMessage).not.toHaveBeenCalled()
  })

  // `MRTR_METHODS` (SEP-2322) admits only `tools/call`, `prompts/get` and `resources/read` -- a
  // `2026-07-28` peer suspending any other method, `tools/list` here, is a protocol violation the
  // client must refuse rather than drive rounds for. Mirrors `ContextServer`'s own handler-side
  // `MRTR_METHODS` gate (`server.ts`).
  test('refuses an input_required result on a 2026-07-28 method that cannot suspend', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'tools/list'
          ? { resultType: 'input_required', requestState: 'st' }
          : undefined,
    })
    await expect(client.request('tools/list', {})).rejects.toThrow(InputRequiredNotSupportedError)
  })

  test('hands the raw suspension back when the call opts in', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      listRoots: [],
      respond: () => ({
        resultType: 'input_required',
        inputRequests: { ask: ROOTS_INPUT_REQUEST },
      }),
    })
    const result = await client.callTool({
      name: 'echo',
      arguments: {},
      allowInputRequired: true,
    })
    // Opting in widens the static return type to include the suspension, so no cast is needed to
    // reach `resultType` after narrowing.
    expectTypeOf(result).toEqualTypeOf<CallToolResult | InputRequiredResult>()
    expect(isInputRequiredResult(result)).toBe(true)

    // A non-literal `boolean` flag (e.g. spread from a caller's options) still resolves an
    // overload rather than falling through to an uncallable implementation signature; it takes the
    // widened return, since the value may be `true`.
    const optIn: boolean = true
    const dynamic = await client.callTool({
      name: 'echo',
      arguments: {},
      allowInputRequired: optIn,
    })
    expectTypeOf(dynamic).toEqualTypeOf<CallToolResult | InputRequiredResult>()
  })

  // `maxTotalTimeout` is documented as covering the leg that produced the first suspension, not
  // only the retries after it. Drives the wire by hand rather than through `createTestClient`'s
  // `respond` (synchronous, so it cannot simulate a slow first leg): the harness delays its
  // `tools/call` answer past the budget, and never answers a second one, so the flow can only
  // pass by raising the total-timeout error itself rather than by retrying.
  test('charges the leg that produced the first suspension against maxTotalTimeout', async () => {
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2026-07-28',
      listRoots: [],
      transport: transports.client,
    })

    void (async () => {
      const discover = await transports.server.read()
      if (discover.done) {
        return
      }
      transports.server.write({
        jsonrpc: '2.0',
        id: (discover.value as ClientRequest).id,
        result: DEFAULT_DISCOVER_RESULT,
      } as ServerMessage)

      const call = await transports.server.read()
      if (call.done) {
        return
      }
      // Longer than `maxTotalTimeout` below: this leg alone must exhaust the budget.
      await new Promise((resolve) => setTimeout(resolve, 50))
      transports.server.write({
        jsonrpc: '2.0',
        id: (call.value as ClientRequest).id,
        result: { resultType: 'input_required', inputRequests: { ask: ROOTS_INPUT_REQUEST } },
      } as ServerMessage)
    })()

    await expect(
      client.callTool({ name: 'echo', arguments: {}, maxTotalTimeout: 10 }),
    ).rejects.toThrow(InputRequiredTotalTimeoutError)

    await transports.dispose()
  })

  test('stops at the round cap', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      inputRequired: { maxRounds: 2 },
      listRoots: [],
      respond: (message) =>
        message.method === 'tools/call'
          ? { resultType: 'input_required', inputRequests: { ask: ROOTS_INPUT_REQUEST } }
          : undefined,
    })
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow(
      InputRequiredRoundsExceededError,
    )
  })

  test('does not send allowInputRequired or maxTotalTimeout on the wire', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({ content: [], resultType: 'complete' }),
    })
    await client.callTool({
      name: 'echo',
      arguments: {},
      allowInputRequired: true,
      maxTotalTimeout: 1_000,
    })
    const call = sent.find((message) => message.method === 'tools/call')
    expect(call?.params).not.toHaveProperty('allowInputRequired')
    expect(call?.params).not.toHaveProperty('maxTotalTimeout')
  })

  test('protocolVersion getter returns the configured revision', () => {
    const { client } = createTestClient({ protocolVersion: '2026-07-28' })
    expect(client.protocolVersion).toBe('2026-07-28')
  })

  test('protocolVersion getter throws before an auto probe resolves', () => {
    const { client } = createTestClient({ protocolVersion: 'auto' })
    expect(() => client.protocolVersion).toThrow()
  })

  test('initialize() throws when the configured revision has no handshake', async () => {
    const { client } = createTestClient({ protocolVersion: '2026-07-28' })
    await expect(client.initialize()).rejects.toThrow(/does not require a handshake/)
  })

  // `ping` is in `2025-11-25`'s `serverMethods` and the spec makes answering it a MUST, so the
  // client must reply `{}`. `2026-07-28` removes the method, so the same frame must not be
  // answered there -- the counterpart of `@mokei/context-server`'s own ping pair.
  test('answers ping on 2025-11-25', async () => {
    await expectClientResponse(
      { protocolVersion: '2025-11-25' },
      { method: 'ping' },
      { result: {} },
    )
  })

  test('does not answer ping on 2026-07-28, which removed the method', async () => {
    const transports = await createReady20260728Transports()

    transports.server.write({ jsonrpc: '2.0', id: 99, method: 'ping' } as ServerMessage)
    const response = await transports.server.read()
    expect(response.value).toMatchObject({ jsonrpc: '2.0', id: 99 })
    expect((response.value as Record<string, unknown>).error).toBeDefined()
    expect((response.value as Record<string, unknown>).result).toBeUndefined()

    await transports.dispose()
  })

  // The wire parser, not the handler switch, is where a peer sending something its own revision
  // cannot produce must be refused: `2026-07-28` has an empty `serverMethods`, so
  // `sampling/createMessage` is not a request that revision admits at all -- a method the
  // revision does not serve, answered METHOD_NOT_FOUND.
  test('2026-07-28 rejects a server request its revision cannot produce', async () => {
    const transports = await createReady20260728Transports()

    transports.server.write({
      jsonrpc: '2.0',
      id: 99,
      method: 'sampling/createMessage',
      params: { maxTokens: 1, messages: [] },
    } as ServerMessage)
    await expect(transports.server.read()).resolves.toMatchObject({
      done: false,
      value: {
        jsonrpc: '2.0',
        id: 99,
        error: { code: METHOD_NOT_FOUND, message: 'Unsupported method: sampling/createMessage' },
      },
    })

    await transports.dispose()
  })

  test('2025-11-25 answers an unknown server request METHOD_NOT_FOUND', async () => {
    await expectClientResponse(
      { protocolVersion: '2025-11-25' },
      { method: 'unknown/method', params: {} } as unknown as Omit<ServerRequest, 'jsonrpc' | 'id'>,
      { error: { code: METHOD_NOT_FOUND, message: 'Unsupported method: unknown/method' } },
    )
  })

  test('2025-11-25 answers a served server request with invalid params INVALID_PARAMS', async () => {
    await expectClientResponse(
      { protocolVersion: '2025-11-25', listRoots: [] },
      { method: 'sampling/createMessage', params: { maxTokens: 'many' } } as unknown as Omit<
        ServerRequest,
        'jsonrpc' | 'id'
      >,
      { error: { code: INVALID_PARAMS, message: 'Invalid params' } },
    )
  })

  test('2025-11-25 answers a malformed server request envelope INVALID_REQUEST', async () => {
    await expectClientResponse(
      { protocolVersion: '2025-11-25' },
      { method: 'roots/list', params: [] } as unknown as Omit<ServerRequest, 'jsonrpc' | 'id'>,
      { error: { code: INVALID_REQUEST, message: 'Invalid request' } },
    )
  })

  test('2025-11-25 still accepts a server request its revision does produce', async () => {
    await expectClientResponse(
      {
        protocolVersion: '2025-11-25',
        listRoots: [{ name: 'root', uri: 'file:///root' }],
      },
      { method: 'roots/list' },
      { result: { roots: [{ name: 'root', uri: 'file:///root' }] } },
    )
  })
})

describe('outbound requests and notifications on the resolved revision', () => {
  // `sent` is typed as requests, but the harness records notifications too -- this is how these
  // tests assert on the notification frames it captured.
  const methodsSent = (sent: Array<ClientRequest>): Array<string> =>
    sent.map((message) => message.method as string)

  // `setLoggingLevel()` and `initialize()` refuse the wrong revision in their own bodies, so
  // they prove nothing about `request()`. These call `request()` directly, which is exactly the
  // surface a caller reaches past those wrappers on -- and where the send would otherwise happen.
  test('request() refuses a method absent from the resolved revision', async () => {
    const { client, sent } = createTestClient({ protocolVersion: '2026-07-28' })
    await expect(client.request('logging/setLevel', { level: 'debug' })).rejects.toThrow(
      MethodNotInRevisionError,
    )
    await expect(client.request('initialize', DEFAULT_INITIALIZE_PARAMS)).rejects.toThrow(
      /initialize does not exist in protocol version 2026-07-28/,
    )
    // Neither refused method reached the wire: the refusal is local, not a `-32601` round-trip.
    // Setup's own `server/discover` is all that was sent, and only once for the two calls.
    expect(methodsSent(sent)).toEqual(['server/discover'])
  })

  // The notification counterpart. `ClientNotifications` spans both revisions, so both of these
  // type-check on a `2026-07-28` client even though that revision's own `clientMessage` union
  // rejects the frames they produce -- they would go out stamped and be refused by the peer.
  test('notify() refuses a notification absent from the resolved revision', async () => {
    const { client, sent } = createTestClient({ protocolVersion: '2026-07-28' })
    await expect(client.notify('roots/list_changed', {})).rejects.toThrow(MethodNotInRevisionError)
    await expect(client.notify('initialized', {})).rejects.toThrow(
      /notifications\/initialized does not exist in protocol version 2026-07-28/,
    )
    // Nothing reached the wire past setup's own request.
    expect(methodsSent(sent)).toEqual(['server/discover'])
  })

  // The gate must not start refusing the revision that still has these, and must not refuse the
  // one notification `ContextRPC` emits by itself -- `notifications/cancelled`, which both
  // revisions keep and which routes through this same override.
  test('2025-11-25 keeps every notification its revision has', async () => {
    const { client, sent } = createTestClient({ protocolVersion: '2025-11-25' })
    await client.notify('roots/list_changed', {})
    expect(methodsSent(sent)).toContain('notifications/roots/list_changed')
  })

  test('request() still allows a method the resolved revision does have', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({ resultType: 'complete', prompts: [] }),
    })
    await expect(client.request('prompts/list', {})).resolves.toBeDefined()
  })

  // Guards the revision the gate must not start refusing anything on. `logging/setLevel` is in
  // `2025-11-25`'s `clientMethods`; going through `request()` rather than `setLoggingLevel()`
  // keeps the server-capability gate out of the result, so only the method gate is under test.
  test('a 2025-11-25 client keeps every method its revision has', async () => {
    const { client, sent } = createTestClient({ protocolVersion: '2025-11-25' })
    await expect(client.request('logging/setLevel', { level: 'debug' })).resolves.toBeDefined()
    expect(methodsSent(sent)).toEqual([
      'initialize',
      'notifications/initialized',
      'logging/setLevel',
    ])
  })

  /** Aborts an in-flight, never-answered request and resolves with the cancellation frame. */
  async function cancelInFlight(
    protocolVersion: ClientParams['protocolVersion'],
  ): Promise<ClientRequest> {
    // Setup's `server/discover` is answered; everything after it is withheld, so the
    // `prompts/list` below stays in flight for the abort to cancel.
    const { client, sent } = createTestClient({
      protocolVersion,
      respond: (message) => (message.method === 'server/discover' ? undefined : WITHHOLD),
    })
    const controller = new AbortController()
    const pending = client.request('prompts/list', {}, { signal: controller.signal })
    await vi.waitFor(() => {
      expect(methodsSent(sent)).toContain('prompts/list')
    })
    controller.abort()
    await expect(pending).rejects.toThrow()
    await vi.waitFor(() => {
      expect(methodsSent(sent)).toContain('notifications/cancelled')
    })
    const last = sent[sent.length - 1]
    if (last == null) {
      throw new Error('no request recorded')
    }
    return last
  }

  // The cancellation has to reach the peer on *every* transport, not just the ones that can read
  // a revision off a session: `ContextRPC._handleMessage` routes `notifications/cancelled`
  // straight to `RequestScheduler.cancel`, which aborts the named request's handler signal if
  // it is running (or drops it unstarted if it is still queued) -- the only code path by which a
  // server could stop working on a call nobody is waiting for any more. The read loop dispatches
  // requests concurrently rather than awaiting each handler before reading the next frame, so a
  // cancellation is read and acted on while the handler it names is genuinely still in flight --
  // the abort lands, it does not merely have the opportunity to. The stamp asserted below is
  // what a peer routes the frame on, which is what has to be right for that abort to land.
  test('2026-07-28 sends a cancellation stamped with its protocol version', async () => {
    const cancelled = await cancelInFlight('2026-07-28')
    const meta = (cancelled.params as { _meta?: Record<string, unknown> })._meta
    // The key a peer routes the notification on when there is no session to place it in.
    expect(meta?.['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28')
    // The request envelope is not copied onto it: a notification is not a request.
    expect(meta).not.toHaveProperty('io.modelcontextprotocol/clientCapabilities')
    expect(meta).not.toHaveProperty('io.modelcontextprotocol/clientInfo')
    // The notification's own params survive decoration.
    expect((cancelled.params as { requestId?: unknown }).requestId).toBeDefined()
  })

  // `2025-11-25` agreed its version in the handshake, so its hook is identity and its frames
  // must stay byte-identical -- the guard on "this revision's behaviour does not change".
  test('2025-11-25 sends a cancellation with no protocol _meta', async () => {
    const cancelled = await cancelInFlight('2025-11-25')
    expect(cancelled.params).toEqual({ requestId: expect.anything() })
  })

  // The decorated frame has to still satisfy the schema the peer validates it against, or the
  // stamp buys routing at the cost of the notification being dropped as invalid.
  test('a decorated cancellation still validates against the revision it names', async () => {
    const cancelled = await cancelInFlight('2026-07-28')
    const validate = createValidator(PROTOCOLS['2026-07-28'].clientMessage)
    expect(validate(cancelled).issues).toBeUndefined()
  })
})

describe('discover()', () => {
  test('caches its result for ttlMs', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        ttlMs: 60_000,
        cacheScope: 'public',
      }),
    })
    const first = await client.discover()
    const second = await client.discover()
    expect(second).toEqual(first)
    expect(sent.filter((message) => message.method === 'server/discover')).toHaveLength(1)
  })

  test('is rejected on 2025-11-25', async () => {
    const { client } = createTestClient({ protocolVersion: '2025-11-25' })
    await expect(client.discover()).rejects.toThrow(/use initialize\(\)/)
  })

  test('listTools rejects with CapabilityNotDeclaredError when the discovered capabilities omit tools', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: {},
              ttlMs: 0,
              cacheScope: 'private',
            }
          : { resultType: 'complete', tools: [] },
    })
    await expect(client.listTools()).rejects.toThrow(CapabilityNotDeclaredError)
  })

  // On 2026-07-28 `#serverCapabilities` never populates (there is no handshake), so until the
  // gate learned to read the discovered capabilities, `listTools()` could not succeed on this
  // revision at all. This proves the positive case, not just the rejection.
  test('listTools succeeds on 2026-07-28 when the discovered capabilities declare tools', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
              ttlMs: 0,
              cacheScope: 'private',
            }
          : { resultType: 'complete', tools: [] },
    })
    await expect(client.listTools()).resolves.toEqual({ resultType: 'complete', tools: [] })
  })

  // `2026-07-28` still advertises `logging: {}` in its capabilities even though
  // `logging/setLevel` is gone from `clientMethods` -- gating this on the discovered
  // capabilities would pass and send a method the server would answer with
  // METHOD_NOT_FOUND. It must refuse client-side instead, without ever calling discover().
  test('setLoggingLevel refuses client-side on 2026-07-28 without consulting discovered capabilities', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: { logging: {} },
              ttlMs: 60_000,
              cacheScope: 'public',
            }
          : undefined,
    })
    await expect(client.setLoggingLevel({ level: 'info' })).rejects.toThrow(
      MethodNotInRevisionError,
    )
    // Exactly one `server/discover`, and it is setup's own -- the refusal consulted no
    // capabilities of its own, or a second one would appear here after it.
    expect(sent.map((message) => message.method)).toEqual(['server/discover'])
  })

  // An unconfigured server returns `ttlMs: 0`, which used to make the capability *gate* re-issue
  // `server/discover` before every gated call, forever. The gate must snapshot the discovered
  // capabilities for the connection's lifetime instead, independent of `discover()`'s own
  // `ttlMs` cache. The one request counted below is setup's own liveness round trip, whose
  // result seeds that snapshot -- neither gated call adds one of its own.
  test('the capability gate sends server/discover exactly once across two gated calls, even when ttlMs is 0', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
              ttlMs: 0,
              cacheScope: 'private',
            }
          : { resultType: 'complete', tools: [] },
    })
    await client.listTools()
    await client.listTools()
    expect(sent.filter((message) => message.method === 'server/discover')).toHaveLength(1)
  })

  // The gating snapshot is justified by "a live connection's declared capabilities cannot change
  // except via a `*_list_changed` notification" -- so that notification has to clear it, or
  // `discover()` and the gate disagree permanently and `listTools()` never recovers.
  test('a tools/list_changed notification reopens the capability gate', async () => {
    let declaresTools = false
    const { client, transports } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: declaresTools ? { tools: {} } : {},
              ttlMs: 0,
              cacheScope: 'private',
            }
          : { resultType: 'complete', tools: [] },
    })
    await expect(client.listTools()).rejects.toThrow(CapabilityNotDeclaredError)

    declaresTools = true
    // Reading the notification back is what makes this deterministic: `_handleNotification`
    // clears the caches before the frame reaches the stream.
    const reader = client.notifications.getReader()
    transports.server.write({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
    } as ServerMessage)
    await reader.read()
    reader.releaseLock()

    await expect(client.listTools()).resolves.toEqual({ resultType: 'complete', tools: [] })
  })

  test('re-requests when its own ttlMs has expired', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        ttlMs: 0,
        cacheScope: 'private',
      }),
    })
    // Three, not two: setup's own `server/discover` seeds the cache, and `ttlMs: 0` expires it
    // immediately, so each explicit call re-requests exactly as it would have without a seed.
    await client.discover()
    await client.discover()
    expect(sent.filter((message) => message.method === 'server/discover')).toHaveLength(3)
  })

  test('a rejected discover clears #discovering so a retry re-requests', async () => {
    let calls = 0
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) => {
        if (message.method !== 'server/discover') {
          return undefined
        }
        calls += 1
        // The first two are setup's liveness round trip and the first explicit call. Setup
        // tolerates an error answer -- a live peer that refuses discovery is still usable -- so
        // both fail here, and only the third succeeds.
        return calls <= 2
          ? { error: { code: -32000, message: 'discover failed' } }
          : {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
              ttlMs: 60_000,
              cacheScope: 'public',
            }
      },
    })
    await expect(client.discover()).rejects.toThrow(/discover failed/)
    await expect(client.discover()).resolves.toMatchObject({ capabilities: { tools: {} } })
    expect(sent.filter((message) => message.method === 'server/discover')).toHaveLength(3)
  })

  test('concurrent callers collapse onto one in-flight request', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        ttlMs: 60_000,
        cacheScope: 'public',
      }),
    })
    const [first, second] = await Promise.all([client.discover(), client.discover()])
    expect(second).toEqual(first)
    expect(sent.filter((message) => message.method === 'server/discover')).toHaveLength(1)
  })

  test('complete succeeds on 2026-07-28 when the discovered capabilities declare completions', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: { completions: {} },
              ttlMs: 0,
              cacheScope: 'private',
            }
          : {
              resultType: 'complete',
              completion: { values: [], total: 0, hasMore: false },
            },
    })
    await expect(
      client.complete({
        ref: { type: 'ref/prompt', name: 'test' },
        argument: { name: 'arg', value: '' },
      }),
    ).resolves.toEqual({
      resultType: 'complete',
      completion: { values: [], total: 0, hasMore: false },
    })
  })

  test('complete rejects with CapabilityNotDeclaredError when the discovered capabilities omit completions', async () => {
    const { client } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: {},
              ttlMs: 0,
              cacheScope: 'private',
            }
          : {
              resultType: 'complete',
              completion: { values: [], total: 0, hasMore: false },
            },
    })
    await expect(
      client.complete({
        ref: { type: 'ref/prompt', name: 'test' },
        argument: { name: 'arg', value: '' },
      }),
    ).rejects.toThrow(CapabilityNotDeclaredError)
  })
})

describe('setup on a revision without a handshake', () => {
  const methodsSent = (sent: Array<ClientRequest>): Array<string> =>
    sent.map((message) => message.method as string)

  // `#setupTimeout` is the only bound anything in setup has, and on `2025-11-25` the handshake
  // is what spends it. A revision with no handshake used to spend nothing at all: `#setup()`
  // reached `#startReadLoop()` and returned, and since `ContextRPC.request` arms a timer only
  // when the caller passes one, a server that is spawned but never writes a byte hung its caller
  // forever. That is not a hypothetical shape -- a crashed-on-startup child process produces it.
  test('a mute server fails setup within setupTimeout instead of hanging', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      setupTimeout: 50,
      respond: () => WITHHOLD,
    })
    await expect(client.listPrompts()).rejects.toThrow(
      /did not respond to server\/discover request within 50ms/,
    )
    // The caller's own request never went out: setup failed before the read loop started.
    expect(methodsSent(sent)).toEqual(['server/discover'])
  })

  // The stamp comes from the *resolved* revision, not from the registry-derived guess the
  // `'auto'` probe uses: setup runs after resolution, so there is nothing to guess, and reusing
  // the probe's constant would label a future handshake-less revision's setup frame with an
  // older revision's version -- a version literal standing in for a capability.
  test('the setup discover is stamped with the resolved revision', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({ resultType: 'complete', prompts: [] }),
    })
    await client.listPrompts()
    const discover = sent.find((message) => message.method === 'server/discover') as ClientRequest
    const meta = (discover.params as { _meta?: Record<string, unknown> })._meta
    expect(meta?.['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28')
    // The full request envelope, the same one every later request carries.
    expect(meta?.['io.modelcontextprotocol/clientCapabilities']).toEqual({})
  })

  // The liveness check must not become a second, stricter handshake. `2026-07-28` does not
  // *require* a peer to implement discovery, so an error answer means "alive, but no discovery
  // here" -- a usable connection. Only silence is a dead peer.
  test('a server that refuses server/discover still yields a usable connection', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: (message) =>
        message.method === 'server/discover'
          ? { error: { code: METHOD_NOT_FOUND, message: 'Method not found' } }
          : { resultType: 'complete', prompts: [] },
    })
    await expect(client.listPrompts()).resolves.toEqual({ resultType: 'complete', prompts: [] })
    expect(methodsSent(sent)).toEqual(['server/discover', 'prompts/list'])
  })

  // A refused discovery must not be cached as if it had answered, or the caller's own
  // `discover()` would resolve with something the server never sent.
  test('a refused setup discovery leaves discover() to re-request', async () => {
    const { client, sent } = createTestClient({
      protocolVersion: '2026-07-28',
      respond: () => ({ error: { code: METHOD_NOT_FOUND, message: 'Method not found' } }),
    })
    await expect(client.discover()).rejects.toThrow(/Method not found/)
    expect(sent.filter((message) => message.method === 'server/discover')).toHaveLength(2)
  })
})

describe("'auto' probe", () => {
  test("'auto' resolves to 2026-07-28 when discover answers", async () => {
    const { client } = createTestClient({
      protocolVersion: 'auto',
      respond: () => ({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        ttlMs: 0,
        cacheScope: 'private',
      }),
    })
    await client.listPrompts()
    expect(client.protocolVersion).toBe('2026-07-28')
  })

  // The probe's answer *is* a `DiscoverResult`, so throwing it away made the first gated call
  // ask for the same thing again -- a redundant POST on every `'auto'` HTTP connection, and both
  // CLI entry points default to `'auto'`. `ttlMs: 0` is the case that matters: it expires
  // `discover()`'s own cache immediately, so only the connection-lifetime capability snapshot
  // can keep the gate from re-requesting.
  test("'auto' sends server/discover once across the probe and two gated calls", async () => {
    const { client, sent } = createTestClient({
      protocolVersion: 'auto',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: { tools: {} },
              ttlMs: 0,
              cacheScope: 'private',
            }
          : { resultType: 'complete', tools: [] },
    })
    await client.listTools()
    await client.listTools()
    expect(sent.filter((message) => message.method === 'server/discover')).toHaveLength(1)
  })

  test("'auto' falls back to 2025-11-25 when discover is not a known method", async () => {
    const { client, sent } = createTestClient({
      protocolVersion: 'auto',
      respond: (message) =>
        message.method === 'server/discover'
          ? { error: { code: -32601, message: 'Method not found' } }
          : undefined,
    })
    await client.listPrompts()
    expect(client.protocolVersion).toBe('2025-11-25')
    expect(sent.map((message) => message.method)).toEqual([
      'server/discover',
      'initialize',
      'notifications/initialized',
      'prompts/list',
    ])
  })

  // The obvious probe design mirrors #initialize()'s bounded-read shape with an independent
  // `_read()`, and that loses this race. The transport's reader is shared and reads are served
  // FIFO (@enkaku/transport's Transport#read() calls reader.read() on one
  // ReadableStreamDefaultReader obtained once via _getReader()): a probe that times out leaves
  // its own `_read()` pending -- a losing `Promise.race` branch doesn't cancel it -- and a fresh,
  // independent `_read()` issued by #initialize() afterward would queue FIFO behind it. The
  // initialize response would then resolve the *abandoned* probe read instead of #initialize()'s
  // own read, which would wait forever for a message that already arrived and silently went
  // to the wrong waiter, eventually dying with its own RequestTimeoutError.
  //
  // This test proves the fix rather than papering over the symptom: it asserts the handshake
  // actually *succeeds* (a real listPrompts() round trip resolves, and `sent` shows the full,
  // correctly-ordered frame sequence), not merely that `protocolVersion` reads '2025-11-25'
  // after the client failed some other way.
  test("'auto' falls back when the probe times out, and the handshake that follows succeeds", async () => {
    const { client, sent } = createTestClient({
      protocolVersion: 'auto',
      setupTimeout: 50,
      respond: (message) => (message.method === 'server/discover' ? WITHHOLD : undefined),
    })
    await expect(client.listPrompts()).resolves.toEqual({ prompts: [] })
    expect(client.protocolVersion).toBe('2025-11-25')
    expect(sent.map((message) => message.method)).toEqual([
      'server/discover',
      'initialize',
      'notifications/initialized',
      'prompts/list',
    ])
  })

  test("'auto' retries with a mutually supported version on -32022", async () => {
    const { client } = createTestClient({
      protocolVersion: 'auto',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              error: {
                code: -32022,
                message: 'Unsupported protocol version',
                data: { supported: ['2025-11-25'], requested: '2026-07-28' },
              },
            }
          : undefined,
    })
    await client.listPrompts()
    expect(client.protocolVersion).toBe('2025-11-25')
  })

  // `initialize()` reaches neither `request()` nor a `#ready` await of its own -- it writes and
  // reads the transport directly -- so the fix that covered the three methods below never covered
  // it, and no test caught that. Under `'auto'` it threw "not resolved yet" synchronously, before
  // the probe that would resolve the revision had started, which made it unusable on every
  // `'auto'` client. Unworkable around, too: it is the only accessor for an `InitializeResult`,
  // so forcing the probe with some other call first resolves the handshake without handing the
  // result back. Calls it as the very first thing on a fresh client, so the gap is exercised
  // rather than ridden over by a probe an earlier call already triggered.
  test("'auto' resolves via initialize when it is the first call made", async () => {
    const { client } = createTestClient({
      protocolVersion: 'auto',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              error: {
                code: -32022,
                message: 'Unsupported protocol version',
                data: { supported: ['2025-11-25'], requested: '2026-07-28' },
              },
            }
          : undefined,
    })
    await expect(client.initialize()).resolves.toEqual(DEFAULT_INITIALIZE_RESULT)
    expect(client.protocolVersion).toBe('2025-11-25')
  })

  // `getPrompt`, `readResource` and `callTool` call `request()` directly with no `#ready` await
  // of their own (unlike `setLoggingLevel`/`complete`/`listTools`/`#listPaged`). Calling any of
  // them *first* under `protocolVersion: 'auto'` used to throw "not resolved yet" synchronously
  // instead of running the probe. Each of the next three tests calls one of them as the very
  // first thing done with a fresh client, so it actually exercises the gap rather than riding on
  // a probe some earlier call already triggered.
  test("'auto' resolves via getPrompt when it is the first call made", async () => {
    const { client } = createTestClient({
      protocolVersion: 'auto',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: {},
              ttlMs: 0,
              cacheScope: 'private',
            }
          : { resultType: 'complete', description: 'd', messages: [] },
    })
    await expect(client.getPrompt({ name: 'test', arguments: {} })).resolves.toEqual({
      resultType: 'complete',
      description: 'd',
      messages: [],
    })
    expect(client.protocolVersion).toBe('2026-07-28')
  })

  test("'auto' resolves via readResource when it is the first call made", async () => {
    const { client } = createTestClient({
      protocolVersion: 'auto',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: {},
              ttlMs: 0,
              cacheScope: 'private',
            }
          : { resultType: 'complete', contents: [] },
    })
    await expect(client.readResource({ uri: 'file:///test' })).resolves.toEqual({
      resultType: 'complete',
      contents: [],
    })
    expect(client.protocolVersion).toBe('2026-07-28')
  })

  test("'auto' resolves via callTool when it is the first call made", async () => {
    const { client } = createTestClient({
      protocolVersion: 'auto',
      respond: (message) =>
        message.method === 'server/discover'
          ? {
              resultType: 'complete',
              supportedVersions: ['2026-07-28'],
              capabilities: {},
              ttlMs: 0,
              cacheScope: 'private',
            }
          : { resultType: 'complete', content: [] },
    })
    await expect(client.callTool({ name: 'echo', arguments: {} })).resolves.toEqual({
      resultType: 'complete',
      content: [],
    })
    expect(client.protocolVersion).toBe('2026-07-28')
  })

  test("'auto' still allows a createMessage handler when the probe falls back to 2025-11-25", async () => {
    const { client } = createTestClient({
      protocolVersion: 'auto',
      createMessage: () => ({
        content: { type: 'text', text: '' },
        model: 'test',
        role: 'assistant',
      }),
      respond: (message) =>
        message.method === 'server/discover'
          ? { error: { code: -32601, message: 'Method not found' } }
          : undefined,
    })
    await expect(client.listPrompts()).resolves.toEqual({ prompts: [] })
    expect(client.protocolVersion).toBe('2025-11-25')
  })
})

describe('ContextRPC configuration surfaced through ClientParams', () => {
  test('maxConcurrentRequests bounds concurrent server-initiated handler execution', async () => {
    const started: Array<string> = []
    let releaseSlow: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })

    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
      maxConcurrentRequests: 1,
      createMessage: async () => {
        started.push('slow')
        await gate
        return { role: 'assistant', model: 'test', content: { type: 'text', text: 'slow' } }
      },
      elicit: () => {
        started.push('quick')
        return { action: 'accept', content: {} }
      },
    })

    client.initialize()
    await handleServerInitialize(transports.server, {
      ...DEFAULT_INITIALIZE_RESULT,
      capabilities: { sampling: {}, elicitation: {} },
    })

    transports.server.write({
      jsonrpc: '2.0',
      id: 1,
      method: 'sampling/createMessage',
      params: { messages: [], maxTokens: 1 },
    } as ServerRequest)
    transports.server.write({
      jsonrpc: '2.0',
      id: 2,
      method: 'elicitation/create',
      params: { message: 'hi', requestedSchema: { type: 'object', properties: {} } },
    } as ServerRequest)

    await vi.waitFor(() => expect(started).toContain('slow'))
    // With the cap at 1, `quick` cannot start until `slow` frees its slot -- the scheduler
    // will not run it early no matter how long this assertion waits, so this is a real
    // invariant rather than a timing race.
    expect(started).toEqual(['slow'])

    releaseSlow()
    await vi.waitFor(() => expect(started).toEqual(['slow', 'quick']))

    await transports.dispose()
  })

  test('onError set via ClientParams receives a server-initiated request handler failure', async () => {
    const onError = vi.fn()
    const transports = new DirectTransports<ServerMessage, ClientMessage>()
    // No `listRoots` configured, so an inbound `roots/list` throws METHOD_NOT_FOUND from
    // `_handleRequest` -- a genuine handler failure, which is what `RPCParams.onError` is
    // documented to report.
    const client = new ContextClient({
      protocolVersion: '2025-11-25',
      transport: transports.client,
      onError,
    })

    client.initialize()
    await handleServerInitialize(transports.server)

    transports.server.write({
      jsonrpc: '2.0',
      id: 1,
      method: 'roots/list',
    } as ServerRequest)

    await expect(transports.server.read()).resolves.toEqual({
      done: false,
      value: { jsonrpc: '2.0', id: 1, error: expect.anything() },
    })
    expect(onError).toHaveBeenCalledTimes(1)

    await transports.dispose()
  })
})
