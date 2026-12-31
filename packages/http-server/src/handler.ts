import { Transport } from '@enkaku/transport'
import {
  type ClientMessage,
  INTERNAL_ERROR,
  INVALID_REQUEST,
  isHandshakeRequired,
  isSupportedProtocolVersion,
  PROTOCOLS,
  type ProtocolVersion,
  type ServerMessage,
} from '@mokei/context-protocol'
import {
  type ContextServer,
  INSUFFICIENT_SCOPE,
  missingScopes,
  type ResolveAuth,
  type ServerTransport,
  type SubscriptionHub,
  type TaskManager,
} from '@mokei/context-server'
import { getMokeiLogger, type Logger } from '@mokei/logger'
import { readJSON } from '@sozai/json'
import { createRuntime, type Runtime } from '@sozai/runtime'
import type { AuthInfo } from '@teikyo/oauth'

import { validateParamHeaders, validateStandardHeaders } from './headers.js'
import {
  appendReplay,
  eventsAfter,
  isSessionOwner,
  type Session,
  SessionManager,
} from './session.js'
import { createSSEStream, SSE_RESPONSE_HEADERS, SSE_STREAM_HIGH_WATER_MARK } from './sse-stream.js'
import { type SSEEvent, SSEWriter } from './sse-writer.js'
import {
  DEFAULT_STATELESS_TIMEOUT_MS,
  readRequestProtocolVersion,
  runStatelessExchange,
} from './stateless.js'
import { runSubscriptionExchange } from './subscriptions.js'

export type HTTPHandlerParams = {
  createServer: (params: {
    transport: ServerTransport
    subscriptionHub?: SubscriptionHub
    connectionID?: string
    tasks?: TaskManager
    auth?: AuthInfo
    resolveAuth?: ResolveAuth
  }) => ContextServer
  subscriptionHub?: SubscriptionHub
  tasks?: TaskManager
  oauth?: { resourceMetadataURL?: string; requiredScopes?: Array<string> }
  runtime?: Partial<Runtime>
  allowedOrigins?: Array<string>
  sessionTimeoutMs?: number
  maxSessions?: number
  replayBufferSize?: number
  maxBodyBytes?: number
  statelessTimeoutMs?: number
  maxStatelessExchanges?: number
  maxSubscriptionExchanges?: number
  logger?: Logger
}

export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024

const MAX_BODY_DEPTH = 128

export const DEFAULT_MAX_STATELESS_EXCHANGES = 100

export const DEFAULT_MAX_SUBSCRIPTION_EXCHANGES = 100

export type HTTPHandler = {
  handleRequest: (request: Request, options?: { auth?: AuthInfo }) => Promise<Response>
  shutdown: () => Promise<void>
  dispose: () => Promise<void>
}

type TransportBridge = {
  controller: ReadableStreamDefaultController<ClientMessage>
  transport: ServerTransport
}

function isMessageBody(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRequest(message: Record<string, unknown>): boolean {
  return (
    'method' in message &&
    (typeof message.id === 'string' || typeof message.id === 'number') &&
    !('result' in message) &&
    !('error' in message)
  )
}

function isResponse(message: Record<string, unknown>): boolean {
  return 'id' in message && ('result' in message || 'error' in message)
}

function isNotification(message: Record<string, unknown>): boolean {
  return 'method' in message && !('id' in message)
}

function isServerResponse(message: Record<string, unknown>): boolean {
  return 'id' in message && !('method' in message)
}

function isServerRequestOrNotification(message: Record<string, unknown>): boolean {
  return 'method' in message
}

async function readBodyText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = request.headers.get('Content-Length')
  if (declared != null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > maxBytes) {
      return null
    }
  }

  const body = request.body
  if (body == null) {
    const text = await request.text()
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return null
    }
    return text
  }

  const reader = body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

function quoteAuthParam(value: string): string {
  return `"${value.replace(/[^\x20-\x7e]/g, '?').replace(/[\\"]/g, '\\$&')}"`
}

export function insufficientScopeResponse(params: {
  server: Pick<ContextServer, 'requiredScopes'>
  body: Record<string, unknown>
  auth: AuthInfo | undefined
  requiredScopes?: Array<string>
  resourceMetadataURL?: string
}): Response | null {
  const { server, body, auth } = params
  if (auth == null) return null
  const toolScopes = server.requiredScopes(body)
  const missing = missingScopes(toolScopes, auth.scopes)
  if (missing.length === 0) return null
  const needed = [...new Set([...(params.requiredScopes ?? []), ...toolScopes])]
  const { name, uri } = (body.params ?? {}) as { name?: unknown; uri?: unknown }
  const target = [name, uri].find((value) => typeof value === 'string')
  const description = `${String(body.method)} ${String(target)} requires scope ${missing.join(' ')}`
  const challenge: Array<[string, string]> = [
    ['error', INSUFFICIENT_SCOPE],
    ['scope', needed.join(' ')],
    ...(params.resourceMetadataURL == null
      ? []
      : [['resource_metadata', params.resourceMetadataURL] as [string, string]]),
    ['error_description', description],
  ]
  const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: {
        code: INVALID_REQUEST,
        message: description,
        data: { error: INSUFFICIENT_SCOPE, scopes: needed },
      },
    }),
    {
      status: 403,
      headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer ${challenge
          .map(([key, value]) => `${key}=${quoteAuthParam(value)}`)
          .join(', ')}`,
      },
    },
  )
}

function shuttingDownResponse(id: unknown): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id: typeof id === 'string' || typeof id === 'number' ? id : null,
      error: { code: INTERNAL_ERROR, message: 'Server is shutting down' },
    }),
    { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } },
  )
}

function tooManySubscriptionExchanges(): Response {
  return new Response('Too many subscription exchanges', {
    status: 503,
    headers: { 'Retry-After': '1' },
  })
}

const DEFAULT_LOCALHOST_ORIGINS = [
  'http://localhost',
  'http://127.0.0.1',
  'http://[::1]',
  'https://localhost',
  'https://127.0.0.1',
  'https://[::1]',
]

type HandleListenParams = {
  request: Request
  body: Record<string, unknown>
  requestID: string | number | null
  auth?: AuthInfo
}

export function createHTTPHandler(params: HTTPHandlerParams): HTTPHandler {
  const {
    createServer,
    allowedOrigins,
    sessionTimeoutMs = 300_000,
    maxSessions = 1000,
    replayBufferSize = 100,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    statelessTimeoutMs = DEFAULT_STATELESS_TIMEOUT_MS,
    maxStatelessExchanges = DEFAULT_MAX_STATELESS_EXCHANGES,
    maxSubscriptionExchanges = DEFAULT_MAX_SUBSCRIPTION_EXCHANGES,
    subscriptionHub,
    tasks,
    oauth,
    runtime: runtimeOverrides,
    logger = getMokeiLogger('http-server'),
  } = params

  function denyInsufficientScope(
    server: Pick<ContextServer, 'requiredScopes'>,
    body: Record<string, unknown>,
    auth: AuthInfo | undefined,
  ): Response | null {
    return insufficientScopeResponse({
      server,
      body,
      auth,
      requiredScopes: oauth?.requiredScopes,
      resourceMetadataURL: oauth?.resourceMetadataURL,
    })
  }

  const runtime = createRuntime(runtimeOverrides)
  let shuttingDown = false
  let shutdownPromise: Promise<void> | undefined

  const bridges = new Map<string, TransportBridge>()

  const statelessTeardowns = new Set<() => void>()

  const listenTeardowns = new Set<() => void>()
  const listenServers = new Set<ContextServer>()

  const streamServers = new Set<ContextServer>()

  const initWaiters = new Map<
    string,
    { requestID: string | number; resolve: (message: ServerMessage) => void }
  >()

  function closeBridge(sessionID: string): void {
    const bridge = bridges.get(sessionID)
    if (bridge != null) {
      bridges.delete(sessionID)
      try {
        bridge.controller.close()
      } catch {}
    }
    initWaiters.delete(sessionID)
  }

  const sessions = new SessionManager({
    maxSessions,
    sessionTimeoutMs,
    onDelete: closeBridge,
  })

  function isLocalhostOrigin(origin: string): boolean {
    return DEFAULT_LOCALHOST_ORIGINS.some(
      (base) => origin === base || origin.startsWith(`${base}:`),
    )
  }

  function validateOrigin(request: Request): boolean {
    if (allowedOrigins?.includes('*')) {
      return true
    }
    const origin = request.headers.get('Origin')
    if (allowedOrigins == null) {
      return origin == null || isLocalhostOrigin(origin)
    }
    if (origin == null) {
      return false
    }
    return allowedOrigins.includes(origin)
  }

  function findSession(sessionID: string, auth: AuthInfo | undefined): Session | undefined {
    const session = sessions.get(sessionID)
    if (session == null || !isSessionOwner(session, auth)) return undefined
    return session
  }

  function validateProtocolVersion(request: Request): boolean {
    const header = request.headers.get('MCP-Protocol-Version')
    return header == null || isSupportedProtocolVersion(header)
  }

  function createTransportBridge(session: Session): TransportBridge {
    let controller!: ReadableStreamDefaultController<ClientMessage>

    const readable = new ReadableStream<ClientMessage>({
      start(c) {
        controller = c
      },
    })

    const writable = new WritableStream<ServerMessage>({
      async write(message) {
        const msg = message as unknown as Record<string, unknown>

        const waiter = initWaiters.get(session.sessionID)
        if (waiter != null && isServerResponse(msg) && msg.id === waiter.requestID) {
          initWaiters.delete(session.sessionID)
          waiter.resolve(message)
          return
        }

        if (isServerResponse(msg)) {
          const requestID = msg.id as string | number
          session.requestAuth.delete(requestID)
          const postStream = session.postStreams.get(requestID)
          if (postStream != null) {
            await postStream.writeEvent({ data: JSON.stringify(message) })
            postStream.close()
            session.postStreams.delete(requestID)
          }
        } else if (isServerRequestOrNotification(msg)) {
          if (session.getStream != null) {
            await session.getStream.writeEvent({ data: JSON.stringify(message) })
          } else {
            const anyStream = session.postStreams.values().next().value
            if (anyStream != null) {
              await anyStream.writeEvent({ data: JSON.stringify(message) })
            }
          }
        }
      },
    })

    const transport = new Transport<ClientMessage, ServerMessage>({
      stream: { readable, writable },
    })

    return { controller, transport }
  }

  async function handlePOST(request: Request, auth?: AuthInfo): Promise<Response> {
    if (!validateOrigin(request)) {
      return new Response('Forbidden', { status: 403 })
    }
    if (!validateProtocolVersion(request)) {
      return new Response('Unsupported MCP-Protocol-Version', { status: 400 })
    }

    const bodyText = await readBodyText(request, maxBodyBytes)
    if (bodyText == null) {
      return new Response('Payload Too Large', { status: 413 })
    }

    const parsed = readJSON({ text: bodyText, check: isMessageBody, maxDepth: MAX_BODY_DEPTH })
    if (!parsed.ok) {
      const isSyntax = parsed.error.data.problem === 'syntax'
      return new Response(isSyntax ? 'Invalid JSON' : 'Invalid message', { status: 400 })
    }
    const body = parsed.value

    if (shuttingDown && (body.method === 'initialize' || body.method === 'subscriptions/listen')) {
      return shuttingDownResponse(body.id)
    }

    const requestVersion = readRequestProtocolVersion(body)
    if (
      requestVersion != null &&
      PROTOCOLS[requestVersion as ProtocolVersion]?.requiresRequestMeta
    ) {
      const mismatch = validateStandardHeaders({ request, body, protocolVersion: requestVersion })
      if (mismatch != null) return mismatch
      return await handleStateless(request, body, auth)
    }

    const sessionID = request.headers.get('Mcp-Session-Id')

    if (sessionID == null && body.method === 'initialize') {
      if (!isRequest(body)) {
        return new Response('Invalid message', { status: 400 })
      }
      return await handleInitialize(body as unknown as ClientMessage, auth)
    }

    if (sessionID == null) {
      return new Response('Mcp-Session-Id header required', { status: 400 })
    }

    const session = findSession(sessionID, auth)
    if (session == null) {
      return new Response('Session not found', { status: 404 })
    }

    sessions.touch(sessionID)

    const bridge = bridges.get(sessionID)
    if (bridge == null) {
      return new Response('Session transport not found', { status: 500 })
    }

    if (isNotification(body) || isResponse(body)) {
      bridge.controller.enqueue(body as unknown as ClientMessage)
      return new Response(null, { status: 202 })
    }

    if (isRequest(body)) {
      const requestID = body.id as string | number

      if (session.server != null) {
        const denied = denyInsufficientScope(session.server, body, auth)
        if (denied != null) return denied
      }

      if (auth != null) session.requestAuth.set(requestID, auth)
      bridge.controller.enqueue(body as unknown as ClientMessage)

      const { readable, writable, release } = createSSEStream()
      const sseWriter = new SSEWriter({
        writable,
        release,
        streamID: `post-${requestID}`,
        replayBufferSize,
        onEvent: (event) => appendReplay(session, event, replayBufferSize),
        logger,
      })

      session.postStreams.set(requestID, sseWriter)

      await sseWriter.writePrimingEvent()

      return new Response(readable, {
        status: 200,
        headers: SSE_RESPONSE_HEADERS,
      })
    }

    return new Response('Invalid message', { status: 400 })
  }

  async function handleStateless(
    request: Request,
    body: Record<string, unknown>,
    auth?: AuthInfo,
  ): Promise<Response> {
    const rawID = body.id
    const requestID: string | number | null =
      typeof rawID === 'string' || typeof rawID === 'number' ? rawID : null

    if (body.method === 'subscriptions/listen' && subscriptionHub != null) {
      if (requestID != null && listenTeardowns.size >= maxSubscriptionExchanges) {
        return tooManySubscriptionExchanges()
      }
      return await handleListen({ request, body, requestID, auth })
    }

    if (requestID != null && statelessTeardowns.size >= maxStatelessExchanges) {
      return new Response('Too many stateless exchanges', {
        status: 503,
        headers: { 'Retry-After': '1' },
      })
    }

    return await runStatelessExchange({
      message: body as unknown as ClientMessage,
      requestID,
      createServer: (transport) => createServer({ transport, subscriptionHub, tasks, auth }),
      authorize: (server) =>
        validateParamHeaders({ request, body, server }) ??
        denyInsufficientScope(server, body, auth),
      hold: (server) => {
        if (!server._streamingMethods.has(body.method as string)) return null
        if (shuttingDown) return shuttingDownResponse(requestID)
        if (listenTeardowns.size >= maxSubscriptionExchanges) {
          return tooManySubscriptionExchanges()
        }
        server._markSingleExchange()
        listenServers.add(server)
        streamServers.add(server)
        void server.disposed.finally(() => {
          listenServers.delete(server)
          streamServers.delete(server)
        })
        return {
          onStart: (teardown) => {
            listenTeardowns.add(teardown)
          },
          onEnd: (teardown) => {
            listenTeardowns.delete(teardown)
          },
        }
      },
      replayBufferSize,
      timeoutMs: statelessTimeoutMs,
      signal: request.signal,
      onStart: (teardown) => {
        statelessTeardowns.add(teardown)
      },
      onEnd: (teardown) => {
        statelessTeardowns.delete(teardown)
      },
      logger,
    })
  }

  async function handleListen({
    request,
    body,
    requestID,
    auth,
  }: HandleListenParams): Promise<Response> {
    const suppliedHub = subscriptionHub as SubscriptionHub
    const hub: SubscriptionHub = {
      acceptTaskIDs: (taskIDs, auth) => suppliedHub.acceptTaskIDs(taskIDs, auth),
      endAllGracefully: () => suppliedHub.endAllGracefully(),
      notify: (key, notification) => suppliedHub.notify(key, notification),
      attachExtensions: (extensions) => suppliedHub.attachExtensions(extensions),
      dispose: () => suppliedHub.dispose(),
      register(entry) {
        const handle = suppliedHub.register(entry)
        if (shuttingDown) {
          void handle.complete().catch((error) => {
            logger.warn('Late subscription completion failed', { error })
          })
        }
        return handle
      },
    }
    return await runSubscriptionExchange({
      message: body as unknown as ClientMessage,
      requestID,
      createServer: ({ transport, subscriptionHub: borrowed, connectionID }) => {
        const server = createServer({
          transport,
          subscriptionHub: borrowed,
          connectionID,
          tasks,
          auth,
        })
        listenServers.add(server)
        void server.disposed.finally(() => {
          listenServers.delete(server)
        })
        return server
      },
      subscriptionHub: hub,
      replayBufferSize,
      runtime,
      signal: request.signal,
      onStart: (teardown) => {
        listenTeardowns.add(teardown)
      },
      onEnd: (teardown) => {
        listenTeardowns.delete(teardown)
      },
      logger,
    })
  }

  async function handleInitialize(message: ClientMessage, auth?: AuthInfo): Promise<Response> {
    let session: Session
    try {
      session = sessions.create(auth)
    } catch {
      return new Response('Too many sessions', { status: 503 })
    }

    let bridge: TransportBridge
    try {
      bridge = createTransportBridge(session)
      bridges.set(session.sessionID, bridge)
      const requestAuth = session.requestAuth
      const server = createServer({
        transport: bridge.transport,
        auth,
        resolveAuth: (requestID) => requestAuth.get(requestID),
      })
      session.server = server
    } catch {
      await sessions.delete(session.sessionID)
      return new Response('Server initialization failed', { status: 500 })
    }

    const msg = message as unknown as Record<string, unknown>
    const requestID = msg.id as string | number

    const responsePromise = new Promise<ServerMessage>((resolve, reject) => {
      const timeout = setTimeout(() => {
        initWaiters.delete(session.sessionID)
        reject(new Error('Initialize timed out'))
      }, 30_000)
      if (typeof timeout === 'object' && 'unref' in timeout) {
        timeout.unref()
      }
      initWaiters.set(session.sessionID, {
        requestID,
        resolve: (message: ServerMessage) => {
          clearTimeout(timeout)
          resolve(message)
        },
      })
    })

    bridge.controller.enqueue(message)

    let response: ServerMessage
    try {
      response = await responsePromise
    } catch {
      await sessions.delete(session.sessionID)
      return new Response('Initialize timed out', { status: 504 })
    }

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': session.sessionID,
      },
    })
  }

  async function handleGET(request: Request, auth?: AuthInfo): Promise<Response> {
    if (!validateOrigin(request)) {
      return new Response('Forbidden', { status: 403 })
    }
    if (!validateProtocolVersion(request)) {
      return new Response('Unsupported MCP-Protocol-Version', { status: 400 })
    }
    const protocol = PROTOCOLS[request.headers.get('MCP-Protocol-Version') as ProtocolVersion]
    if (protocol != null && !isHandshakeRequired(protocol)) {
      return new Response('Method not allowed', { status: 405 })
    }

    const sessionID = request.headers.get('Mcp-Session-Id')
    if (sessionID == null) {
      return new Response('Mcp-Session-Id header required', { status: 400 })
    }

    const session = findSession(sessionID, auth)
    if (session == null) {
      return new Response('Session not found', { status: 404 })
    }

    sessions.touch(sessionID)

    const lastEventID = request.headers.get('Last-Event-ID')
    const replayEvents: Array<SSEEvent> =
      lastEventID != null ? eventsAfter(session, lastEventID) : []

    if (session.getStream != null) {
      session.getStream.close()
      session.getStream = null
    }

    const highWaterMark = Math.max(SSE_STREAM_HIGH_WATER_MARK, replayEvents.length + 1)
    const { readable, writable, release } = createSSEStream(highWaterMark)
    const sseWriter = new SSEWriter({
      writable,
      release,
      streamID: `get-${sessionID}`,
      replayBufferSize,
      onEvent: (event) => appendReplay(session, event, replayBufferSize),
      logger,
    })

    let releaseLiveWrites!: () => void
    sseWriter.deferLiveWritesUntil(new Promise<void>((resolve) => (releaseLiveWrites = resolve)))
    session.getStream = sseWriter

    try {
      await sseWriter.writePrimingEvent()
      for (const event of replayEvents) {
        await sseWriter.writeRawEvent(event)
      }
    } finally {
      releaseLiveWrites()
    }

    return new Response(readable, {
      status: 200,
      headers: SSE_RESPONSE_HEADERS,
    })
  }

  async function handleDELETE(request: Request, auth?: AuthInfo): Promise<Response> {
    if (!validateOrigin(request)) {
      return new Response('Forbidden', { status: 403 })
    }
    if (!validateProtocolVersion(request)) {
      return new Response('Unsupported MCP-Protocol-Version', { status: 400 })
    }
    const protocol = PROTOCOLS[request.headers.get('MCP-Protocol-Version') as ProtocolVersion]
    if (protocol != null && !isHandshakeRequired(protocol)) {
      return new Response('Method not allowed', { status: 405 })
    }

    const sessionID = request.headers.get('Mcp-Session-Id')
    if (sessionID == null) {
      return new Response('Mcp-Session-Id header required', { status: 400 })
    }

    const session = findSession(sessionID, auth)
    if (session == null) {
      return new Response('Session not found', { status: 404 })
    }

    await sessions.delete(sessionID)

    return new Response(null, { status: 204 })
  }

  async function handleRequest(request: Request, options?: { auth?: AuthInfo }): Promise<Response> {
    const method = request.method.toUpperCase()

    switch (method) {
      case 'POST':
        return await handlePOST(request, options?.auth)
      case 'GET':
        return await handleGET(request, options?.auth)
      case 'DELETE':
        return await handleDELETE(request, options?.auth)
      default:
        return new Response('Method not allowed', { status: 405 })
    }
  }

  function shutdown(): Promise<void> {
    shuttingDown = true
    shutdownPromise ??= (async () => {
      await subscriptionHub?.endAllGracefully()
      await Promise.allSettled(Array.from(streamServers, (server) => server.dispose()))
      await sessions.dispose()
    })()
    return shutdownPromise
  }

  async function dispose(): Promise<void> {
    const listenServerSnapshot = [...listenServers]

    await sessions.dispose()

    for (const sessionID of bridges.keys()) {
      closeBridge(sessionID)
    }
    initWaiters.clear()

    for (const teardown of [...statelessTeardowns]) {
      teardown()
    }
    statelessTeardowns.clear()

    for (const teardown of [...listenTeardowns]) {
      teardown()
    }
    listenTeardowns.clear()
    await Promise.all(listenServerSnapshot.map((server) => server.disposed))
    listenServers.clear()
  }

  return { handleRequest, shutdown, dispose }
}
