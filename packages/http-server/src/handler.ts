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
  /**
   * Builds a `ContextServer` for one connection; the object form passes the hub to borrow and a
   * listen POST's `connectionID`. On the `2025-11-25` session path forward both `auth` and
   * `resolveAuth` so handlers see current scopes after a token refresh.
   */
  createServer: (params: {
    transport: ServerTransport
    subscriptionHub?: SubscriptionHub
    connectionID?: string
    tasks?: TaskManager
    auth?: AuthInfo
    resolveAuth?: ResolveAuth
  }) => ContextServer
  /**
   * A caller-owned durable `SubscriptionHub`: a `2026-07-28` listen POST borrows it (without one:
   * `METHOD_NOT_FOUND`); never disposed by the handler. `dispose()` is the abrupt backstop: call
   * `handler.shutdown()` first to gracefully end every subscription in the hub (`serveHTTP` does).
   */
  subscriptionHub?: SubscriptionHub
  tasks?: TaskManager
  /**
   * Challenge details for `403 insufficient_scope`: `resourceMetadataURL` is sent as
   * `resource_metadata`, `requiredScopes` listed in `scope`. `mcpPlugin` fills both.
   */
  oauth?: { resourceMetadataURL?: string; requiredScopes?: Array<string> }
  /** RN-safe runtime primitives (`@sozai/runtime`); defaults filled in when omitted. */
  runtime?: Partial<Runtime>
  /**
   * Controls Origin header validation:
   * - Unset (default): localhost-only. Requests without an Origin header (non-browser clients)
   *   are allowed. Requests with a foreign Origin are rejected (DNS-rebinding protection).
   * - `['*']`: Disable validation -- all origins are accepted.
   * - Any other array: Exact-match allowlist. A missing Origin header is rejected.
   */
  allowedOrigins?: Array<string>
  sessionTimeoutMs?: number
  maxSessions?: number
  replayBufferSize?: number
  /** Maximum accepted POST body size in bytes (default: 4 MiB). Oversized bodies get a 413. */
  maxBodyBytes?: number
  /** How long a stateless `2026-07-28` exchange waits for its server (default: 30000). */
  statelessTimeoutMs?: number
  /**
   * Max in-flight stateless exchanges (default: {@link DEFAULT_MAX_STATELESS_EXCHANGES}); past it a
   * POST gets `503`. `statelessTimeoutMs` is no substitute: it clears on the first write, so a
   * tool blocking after one progress notification holds its server indefinitely.
   */
  maxStatelessExchanges?: number
  /**
   * Max in-flight listen exchanges (default: {@link DEFAULT_MAX_SUBSCRIPTION_EXCHANGES}); past it a
   * listen POST gets `503`. Streaming extension methods count here too, after first being admitted
   * under `maxStatelessExchanges` (only the built server tells) and then freeing that slot.
   */
  maxSubscriptionExchanges?: number
  /** Optional logger (defaults to the `mokei:http-server` logger) */
  logger?: Logger
}

/** Default maximum accepted POST body size, in bytes (4 MiB). */
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024

/**
 * Default cap on concurrent stateless exchanges. Well below `maxSessions`' 1000: a session is one
 * client, an exchange one in-flight request holding a whole `ContextServer`.
 */
export const DEFAULT_MAX_STATELESS_EXCHANGES = 100

/**
 * Default cap on concurrent `subscriptions/listen` exchanges; each holds a per-POST server for its
 * life, so well below `maxSessions`.
 */
export const DEFAULT_MAX_SUBSCRIPTION_EXCHANGES = 100

export type HTTPHandler = {
  handleRequest: (request: Request, options?: { auth?: AuthInfo }) => Promise<Response>
  /** Refuses new sessions and listens, then gracefully ends hub and session subscriptions. */
  shutdown: () => Promise<void>
  /**
   * Tears the handler down; awaits every in-flight listen server's bounded disposal (held-response
   * flush).
   */
  dispose: () => Promise<void>
}

type TransportBridge = {
  controller: ReadableStreamDefaultController<ClientMessage>
  transport: ServerTransport
}

function isRequest(message: Record<string, unknown>): boolean {
  return 'method' in message && 'id' in message && !('result' in message) && !('error' in message)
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

/**
 * Reads a body as text, returning `null` past `maxBytes` (caller sends 413) without buffering an
 * unbounded payload. Checks Content-Length first, then counts streamed bytes (the header can be
 * absent or wrong when chunked).
 */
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
    // No readable stream available (some runtimes/mocks): fall back to text() and
    // check the decoded size after the fact.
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

/**
 * Quote an auth-param value (RFC 9110 §11.2): characters outside printable ASCII become `?`
 * (a non-Latin-1 header value would make the response throw), then `\` and `"` are escaped.
 */
function quoteAuthParam(value: string): string {
  return `"${value.replace(/[^\x20-\x7e]/g, '?').replace(/[\\"]/g, '\\$&')}"`
}

/**
 * The `403` for a token lacking the called tool's scopes, or `null` (also with no auth: scopes bind
 * only authenticated callers). Decided from the parsed body, never `Mcp-Method`/`Mcp-Name`, which
 * are unchecked against the body.
 */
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
  const description = `${String(body.method)} ${String(name ?? uri)} requires scope ${missing.join(' ')}`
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

  // Resolved once and threaded to every listen exchange, which mints its per-POST `connectionID`
  // from `getRandomID()`. A single shared instance is the "handler's own runtime" the subscription
  // exchange doc refers to.
  const runtime = createRuntime(runtimeOverrides)
  let shuttingDown = false
  let shutdownPromise: Promise<void> | undefined

  // Map session IDs to their transport bridges
  const bridges = new Map<string, TransportBridge>()

  // Teardown handles of in-flight stateless exchanges, so shutdown ends them. Keyless on purpose:
  // never addressable by anything a client sends.
  const statelessTeardowns = new Set<() => void>()

  // Same for in-flight listens, plus their per-POST servers so `dispose()` awaits each bounded
  // held-response flush. Separate from `statelessTeardowns`: not counted against
  // `maxStatelessExchanges`.
  const listenTeardowns = new Set<() => void>()
  const listenServers = new Set<ContextServer>()

  // Also in `listenServers`; `shutdown()` disposes them gracefully (the hub's `endAllGracefully()`
  // reaches only listens).
  const streamServers = new Set<ContextServer>()

  // Map session IDs to promises that resolve when a specific request ID gets a response
  // Used for the initialize flow where we need to capture the response synchronously
  const initWaiters = new Map<
    string,
    { requestID: string | number; resolve: (message: ServerMessage) => void }
  >()

  // Release the transport bridge (and any pending init waiter) for a session.
  // Idempotent: safe to call from explicit DELETE, init failure, and the
  // SessionManager's idle-cleanup timer (via onDelete) without double-closing.
  function closeBridge(sessionID: string): void {
    const bridge = bridges.get(sessionID)
    if (bridge != null) {
      bridges.delete(sessionID)
      try {
        bridge.controller.close()
      } catch {
        // Controller may already be closed.
      }
    }
    initWaiters.delete(sessionID)
  }

  const sessions = new SessionManager({
    maxSessions,
    sessionTimeoutMs,
    // Ensures a timed-out session's bridge is torn down, not leaked.
    onDelete: closeBridge,
  })

  function isLocalhostOrigin(origin: string): boolean {
    // Match scheme+host with any port: e.g. http://localhost:3000.
    return DEFAULT_LOCALHOST_ORIGINS.some(
      (base) => origin === base || origin.startsWith(`${base}:`),
    )
  }

  function validateOrigin(request: Request): boolean {
    // Explicit wildcard opts out entirely.
    if (allowedOrigins?.includes('*')) {
      return true
    }
    const origin = request.headers.get('Origin')
    if (allowedOrigins == null) {
      // Secure default: localhost only. No Origin header (non-browser client) is allowed.
      return origin == null || isLocalhostOrigin(origin)
    }
    // Allowlist configured: a missing Origin is not allowed.
    if (origin == null) {
      return false
    }
    return allowedOrigins.includes(origin)
  }

  // A session opened by another subject reports as missing, so a valid token cannot probe session
  // ids or drive another's session.
  function findSession(sessionID: string, auth: AuthInfo | undefined): Session | undefined {
    const session = sessions.get(sessionID)
    if (session == null || !isSessionOwner(session, auth)) return undefined
    return session
  }

  function validateProtocolVersion(request: Request): boolean {
    const header = request.headers.get('MCP-Protocol-Version')
    // Absent header allowed for backward compatibility (treated as the version
    // negotiated at initialize). A present header must be supported.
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

        // Check if this is a response to an init waiter
        const waiter = initWaiters.get(session.sessionID)
        if (waiter != null && isServerResponse(msg) && msg.id === waiter.requestID) {
          initWaiters.delete(session.sessionID)
          waiter.resolve(message)
          return
        }

        // Is this a response? (has 'id', no 'method')
        if (isServerResponse(msg)) {
          const requestID = msg.id as string | number
          session.requestAuth.delete(requestID)
          const postStream = session.postStreams.get(requestID)
          if (postStream != null) {
            await postStream.writeEvent({ data: JSON.stringify(message) })
            postStream.close()
            session.postStreams.delete(requestID)
          }
        }
        // Is this a server request or notification? (has 'method')
        else if (isServerRequestOrNotification(msg)) {
          if (session.getStream != null) {
            await session.getStream.writeEvent({ data: JSON.stringify(message) })
          } else {
            // Fall back to any active post stream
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

    // Enforce a body-size cap before buffering/parsing to avoid an unbounded-memory DoS.
    const bodyText = await readBodyText(request, maxBodyBytes)
    if (bodyText == null) {
      return new Response('Payload Too Large', { status: 413 })
    }

    let body: Record<string, unknown>
    try {
      body = JSON.parse(bodyText) as Record<string, unknown>
    } catch {
      return new Response('Invalid JSON', { status: 400 })
    }

    if (shuttingDown && (body.method === 'initialize' || body.method === 'subscriptions/listen')) {
      return shuttingDownResponse(body.id)
    }

    // Revisions requiring per-request `_meta` have no session: served statelessly, any
    // `Mcp-Session-Id` ignored. Gate on `requiresRequestMeta`, not the `_meta` key: a session
    // request may stamp it too, and moving it off its session would discard its state.
    const requestVersion = readRequestProtocolVersion(body)
    if (
      requestVersion != null &&
      PROTOCOLS[requestVersion as ProtocolVersion]?.requiresRequestMeta
    ) {
      // SEP-2243: the standard headers must agree with the body (and be present on a request).
      // Checked before the scope gate, so a malformed request is a `400` and never a `403`.
      const mismatch = validateStandardHeaders({ request, body, protocolVersion: requestVersion })
      if (mismatch != null) return mismatch
      return await handleStateless(request, body, auth)
    }

    const sessionID = request.headers.get('Mcp-Session-Id')

    // Initialize request: no session ID and message is 'initialize'
    if (sessionID == null && body.method === 'initialize') {
      return await handleInitialize(body as unknown as ClientMessage, auth)
    }

    // All other POST requests require a session ID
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

    // Is this a notification or response? (no result expected)
    if (isNotification(body) || isResponse(body)) {
      bridge.controller.enqueue(body as unknown as ClientMessage)
      return new Response(null, { status: 202 })
    }

    // Is this a request? (expects a result)
    if (isRequest(body)) {
      const requestID = body.id as string | number

      // Before the enqueue, so a call the token may not make never reaches the session server
      // and the answer can still be a `403` rather than an error inside the SSE stream.
      if (session.server != null) {
        const denied = denyInsufficientScope(session.server, body, auth)
        if (denied != null) return denied
      }

      // Recorded before the enqueue so the session server's `resolveAuth` finds it.
      if (auth != null) session.requestAuth.set(requestID, auth)
      bridge.controller.enqueue(body as unknown as ClientMessage)

      // Open SSE stream for the response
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

      // Send priming event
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

    // A listen POST is served held-open, but only with a hub to borrow; otherwise it falls through
    // to `runStatelessExchange`, where the hub-less per-POST server answers `METHOD_NOT_FOUND`.
    if (body.method === 'subscriptions/listen' && subscriptionHub != null) {
      // Refuse before building anything (mirrors the `maxStatelessExchanges` gate below);
      // `listenTeardowns` counts in-flight listens. An id-less frame holds no slot, so let it pass.
      if (requestID != null && listenTeardowns.size >= maxSubscriptionExchanges) {
        return tooManySubscriptionExchanges()
      }
      return await handleListen(request, body, requestID, auth)
    }

    // `Retry-After: 1`: the cap frees as handlers return. After the id is parsed: an id-less frame
    // takes no slot. `requestID` tests `body.id` not kind, so a *response* would take one, but is
    // unreachable (routing needs `params._meta`). Revisit if responses become routable.
    if (requestID != null && statelessTeardowns.size >= maxStatelessExchanges) {
      return new Response('Too many stateless exchanges', {
        status: 503,
        headers: { 'Retry-After': '1' },
      })
    }

    return await runStatelessExchange({
      message: body as unknown as ClientMessage,
      requestID,
      // The stateless per-POST server borrows the durable hub (if any) so its advertised
      // capabilities -- `resources.subscribe` in particular -- match the listen path's. It never
      // registers a subscription itself, so no `connectionID` is threaded here.
      createServer: (transport) => createServer({ transport, subscriptionHub, tasks, auth }),
      // `Mcp-Param-*` headers need the tool's schema, so they are checked here rather than with
      // the standard headers, and still before the scope check: a malformed request is a `400`.
      authorize: (server) =>
        validateParamHeaders({ request, body, server }) ??
        denyInsufficientScope(server, body, auth),
      // Streaming extension methods are served like a listen (no deadline, own cap, refused during
      // shutdown, tracked); only the built server knows its extensions, so decide here.
      hold: (server) => {
        if (!server._streamingMethods.has(body.method as string)) return null
        if (shuttingDown) return shuttingDownResponse(requestID)
        if (listenTeardowns.size >= maxSubscriptionExchanges) {
          return tooManySubscriptionExchanges()
        }
        // Abrupt stream end must end this exchange even with no hub to borrow.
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
      // The client hanging up is a stateless exchange's only cancellation channel.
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

  /**
   * Serves a `subscriptions/listen` POST via a per-POST `ContextServer` borrowing the hub (only
   * reached with a hub configured). The server is tracked for `dispose()`'s bounded flush; the
   * teardown is tracked so shutdown can end an idle listen.
   */
  async function handleListen(
    request: Request,
    body: Record<string, unknown>,
    requestID: string | number | null,
    auth?: AuthInfo,
  ): Promise<Response> {
    const suppliedHub = subscriptionHub as SubscriptionHub
    const hub: SubscriptionHub = {
      acceptTaskIDs: (taskIDs, auth) => suppliedHub.acceptTaskIDs(taskIDs, auth),
      endAllGracefully: () => suppliedHub.endAllGracefully(),
      notify: (key, notification) => suppliedHub.notify(key, notification),
      attachExtensions: (extensions) => suppliedHub.attachExtensions(extensions),
      dispose: () => suppliedHub.dispose(),
      register(entry) {
        const handle = suppliedHub.register(entry)
        // Admission can precede shutdown while the acknowledgement delays registration.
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
      // The handler's resolved runtime: the exchange mints its per-POST `connectionID` from it.
      runtime,
      // Client disconnect / response-body cancellation is a listen's teardown trigger.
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
      // A session server manages its own subscription lifecycle (via its own config); the
      // handler's durable hub is the stateless-path hub, so it is not threaded here.
      const requestAuth = session.requestAuth
      const server = createServer({
        transport: bridge.transport,
        auth,
        resolveAuth: (requestID) => requestAuth.get(requestID),
      })
      session.server = server
    } catch {
      // Deleting the session fires onDelete, which tears down the bridge.
      await sessions.delete(session.sessionID)
      return new Response('Server initialization failed', { status: 500 })
    }

    // Set up a waiter to capture the initialize response
    const msg = message as unknown as Record<string, unknown>
    const requestID = msg.id as string | number

    const responsePromise = new Promise<ServerMessage>((resolve, reject) => {
      const timeout = setTimeout(() => {
        initWaiters.delete(session.sessionID)
        reject(new Error('Initialize timed out'))
      }, 30_000)
      // Don't prevent process exit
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

    // Enqueue the initialize message to the transport
    bridge.controller.enqueue(message)

    let response: ServerMessage
    try {
      response = await responsePromise
    } catch {
      // Deleting the session fires onDelete, which tears down the bridge.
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
    // A revision without handshake has no session to attach a stream to. Keyed on the header (a GET
    // has no body); an absent header falls through to the session lookup, keeping header-less
    // `2025-11-25` GETs working.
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

    // Check for Last-Event-ID for resumability -- resolve replay events across all
    // of the session's streams (POST and GET), not just the previous GET buffer.
    const lastEventID = request.headers.get('Last-Event-ID')
    const replayEvents: Array<SSEEvent> =
      lastEventID != null ? eventsAfter(session, lastEventID) : []

    // Close any existing GET stream
    if (session.getStream != null) {
      session.getStream.close()
      session.getStream = null
    }

    // Size to hold the priming frame plus the whole replay, so writes never park for a reader that
    // attaches only after the Response returns (else deadlock). Live traffic is bounded by the same
    // mark.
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

    // Publish before any `await`: (a) a superseding GET closes this stream deterministically rather
    // than racing a null slot, (b) live messages during replay reach this stream. Gate live writes
    // behind the replay.
    let releaseLiveWrites!: () => void
    sseWriter.deferLiveWritesUntil(new Promise<void>((resolve) => (releaseLiveWrites = resolve)))
    session.getStream = sseWriter

    // Priming frame, then replay snapshot, with original event ids kept for the client's cursor.
    // `finally` releases gated live writes even if a write throws.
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
    // DELETE exists only to terminate a session, and a session is what a handshake
    // establishes: a revision without one never creates anything to terminate. Nullish for
    // an unrecognised or absent header, which falls through to the session lookup below.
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

    // Delete session (disposes server, closes all streams); onDelete releases the bridge.
    // Awaited so the 204 is not returned until the session server has actually been disposed.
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
      // Complete borrowed subscriptions before disposing the sessions that own their own hubs.
      await subscriptionHub?.endAllGracefully()
      // allSettled: one failing dispose must not skip the sessions below.
      await Promise.allSettled(Array.from(streamServers, (server) => server.dispose()))
      await sessions.dispose()
    })()
    return shutdownPromise
  }

  async function dispose(): Promise<void> {
    // Snapshot the in-flight listen servers before any teardown runs: each server's disposal
    // removes it from the set (via its `disposed` handler), so the set is unsafe to await over
    // once teardown has begun.
    const listenServerSnapshot = [...listenServers]

    // Disposing the manager deletes every session, firing onDelete (closeBridge) for each --
    // which releases its bridge and init waiter. Awaited so each session server's disposal
    // (and its own held-response flush) completes before the handler is considered torn down.
    await sessions.dispose()

    // Backstop: release any bridge/waiter not tied to a live session.
    for (const sessionID of bridges.keys()) {
      closeBridge(sessionID)
    }
    initWaiters.clear()

    // Iterate a copy: each teardown removes its own handle from the set as it runs.
    for (const teardown of [...statelessTeardowns]) {
      teardown()
    }
    statelessTeardowns.clear()

    // Fire each listen's abrupt teardown, then await each per-POST server's bounded disposal (its
    // `_beforeTransportClose` + held-response flush, <=5s).
    for (const teardown of [...listenTeardowns]) {
      teardown()
    }
    listenTeardowns.clear()
    await Promise.all(listenServerSnapshot.map((server) => server.disposed))
    listenServers.clear()
  }

  return { handleRequest, shutdown, dispose }
}
