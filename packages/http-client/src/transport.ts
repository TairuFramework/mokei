import { Transport } from '@enkaku/transport'
import type { ClientParams, ClientTransport } from '@mokei/context-client'
import {
  brandTransportFailure,
  ContextClient,
  type ContextTypes,
  TRANSPORT_FAILURE,
  type TransportFailure,
  type UnknownContextTypes,
} from '@mokei/context-client'
import type {
  ClientMessage,
  ProtocolVersion,
  RequestID,
  ServerMessage,
} from '@mokei/context-protocol'
import {
  HEADER_MISMATCH,
  isHandshakeRequired,
  isSupportedProtocolVersion,
  MCP_NAME_HEADER_SOURCE,
  META_PROTOCOL_VERSION,
  PROTOCOLS,
} from '@mokei/context-protocol'
import { getMokeiLogger, type Logger } from '@mokei/logger'
import { EventEmitter } from '@sozai/event'
import { createRuntime, type Runtime } from '@sozai/runtime'
import { createReadable, writeTo } from '@sozai/stream'
import { parseServerSentEvents } from 'parse-sse'

import { buildHTTPHeaders, type HTTPAuthOptions } from './auth.js'
import {
  AuthRequiredError,
  NetworkError,
  SESSION_EXPIRED_CODE,
  SESSION_EXPIRED_MESSAGE,
} from './errors.js'
import { REQUEST_INTERACTION, type RequestInteraction } from './interaction.js'
import {
  type ClientCredentialsConfig,
  resolveClientCredentials,
} from './oauth/client-credentials.js'
import { withCredentialRedirectGuard } from './redirect-guard.js'
import {
  REQUEST_TIMEOUT,
  RequestTimeoutError,
  type TimedRequestInit,
  withRequestTimeout,
} from './request-timeout.js'
import {
  buildParamHeaders,
  collectHeaderAnnotations,
  encodeHeaderValue,
  type HeaderAnnotation,
} from './x-mcp-header.js'

const INTERNAL_ERROR_CODE = -32603

const INVALID_MESSAGE = 'Invalid message in response'

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isServerMessage(value: unknown): value is ServerMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const { id, method } = value as Record<string, unknown>
  return method === undefined
    ? id === null || typeof id === 'string' || typeof id === 'number'
    : typeof method === 'string'
}

function isReplyTo(message: ServerMessage, requestID: string | number | null): boolean {
  return requestID != null && !('method' in message) && message.id === requestID
}

function toolsOf(message: unknown): unknown {
  const result = (message as { result?: unknown } | null | undefined)?.result
  return (result as { tools?: unknown } | null | undefined)?.tools
}

function brandCarriedError(
  carried: Record<string, unknown>,
  failure: TransportFailure,
): Record<string, unknown> {
  const error = { ...(carried.error as Record<string, unknown>) }
  Object.defineProperty(error, TRANSPORT_FAILURE, { value: failure, enumerable: true })
  return { ...carried, error }
}

function parseJSONRPCError(
  body: string,
  requestID: string | number | null,
): Record<string, unknown> | null {
  if (requestID == null || body === '') {
    return null
  }
  const parsed = parseJSON(body)
  if (parsed == null || typeof parsed !== 'object') {
    return null
  }
  const record = parsed as Record<string, unknown>
  const error = record.error
  if (
    record.jsonrpc !== '2.0' ||
    record.id !== requestID ||
    error == null ||
    typeof error !== 'object'
  ) {
    return null
  }
  const errorRecord = error as Record<string, unknown>
  return typeof errorRecord.code === 'number' && typeof errorRecord.message === 'string'
    ? record
    : null
}

function isParamHeaderMismatch(carried: Record<string, unknown>): boolean {
  const error = carried.error as { code?: unknown; data?: unknown } | undefined
  if (error?.code !== HEADER_MISMATCH) {
    return false
  }
  const data = error.data as { mismatch?: unknown } | undefined
  const header = (data?.mismatch as { header?: unknown } | undefined)?.header
  return typeof header === 'string' && header.toLowerCase().startsWith('mcp-param-')
}

function sameParamHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

async function readRefreshResponse(response: Response, refreshID: string): Promise<unknown> {
  const contentType = response.headers.get('Content-Type') ?? ''
  if (contentType.includes('application/json')) {
    return parseJSON(await response.text())
  }
  if (!contentType.includes('text/event-stream')) {
    await response.body?.cancel().catch(() => {})
    return undefined
  }
  const reader = parseServerSentEvents(response).getReader()
  try {
    while (true) {
      const { done, value: event } = await reader.read()
      if (done) return undefined
      if (event.data == null || event.data.trim() === '') continue
      const message = parseJSON(event.data)
      if (isServerMessage(message) && isReplyTo(message, refreshID)) {
        return message
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export type FetchMiddleware = (next: FetchLike) => FetchLike

export type HTTPTransportParams = {
  url: string
  headers?: Record<string, string>
  auth?: HTTPAuthOptions
  timeout?: number
  refreshTimeout?: number
  logger?: Logger
  protocolVersionHeader?: string
  fetchMiddleware?: FetchMiddleware
  interactive?: boolean
  runtime?: Runtime
}

function hasSession(version: string | null): boolean {
  if (version == null || !isSupportedProtocolVersion(version)) {
    return true
  }
  return isHandshakeRequired(PROTOCOLS[version])
}

export const DEFAULT_HTTP_TIMEOUT = 30_000

export const DEFAULT_HTTP_REFRESH_TIMEOUT = 10_000

export const DEFAULT_GET_RECONNECT_BASE_MS = 1_000

export const MIN_GET_RECONNECT_MS = 100

export const MAX_GET_RECONNECT_MS = 30_000

export const DEFAULT_DISPOSE_TIMEOUT = 5_000

export type DisposeHTTPTransportParams = {
  terminateSession?: boolean
}

type FailRequestParams = {
  requestID: string | number | null
  code: number
  errorMessage: string
  failure?: TransportFailure
}

type RefusalStatus = 400 | 401 | 403

export type ConnectionEvent =
  | { type: 'failed'; error: NetworkError }
  | { type: 'session-expired' }
  | { type: 'stream-refused'; status: RefusalStatus }

function isSameURL(candidate: string, url: string): boolean {
  try {
    return new URL(candidate).href === new URL(url).href
  } catch {
    return false
  }
}

export class HTTPTransport extends Transport<ServerMessage, ClientMessage> {
  #url: string
  #headers: Record<string, string>
  #timeout: number
  #refreshTimeout: number
  #sessionID: string | null = null
  #lastEventID: string | null = null
  #retryMs: number | null = null
  #disposed = false
  #controller: ReadableStreamDefaultController<ServerMessage> | null = null
  #getStreamAbortController: AbortController | null = null
  #pendingMethods = new Map<string | number, string>()
  #exchangeControllers = new Map<
    string | number,
    { cancelled: boolean; cancellable: boolean; controller: AbortController }
  >()
  #untrackedControllers = new Set<AbortController>()
  #internalRequestCount = 0
  #streamEvents = new EventEmitter<{ closed: { requestID: RequestID; error?: Error } }>()
  #connectionEvents = new EventEmitter<{ connection: ConnectionEvent }>()
  #listenFailures = 0
  #getFailures = 0
  #runtime: Runtime
  #getRefused = false
  #refusalReported = false
  #lastRefusedRetryAt: number | null = null

  #clearExchange(requestID: string | number): void {
    this.#pendingMethods.delete(requestID)
    this.#exchangeControllers.delete(requestID)
  }

  #releaseController(trackedID: string | number | null, controller: AbortController): void {
    if (trackedID != null) {
      this.#clearExchange(trackedID)
    } else {
      this.#untrackedControllers.delete(controller)
    }
  }

  #cacheToolAnnotations(tools: Array<unknown>): Array<unknown> {
    const kept: Array<unknown> = []
    for (const entry of tools) {
      const name = (entry as { name?: unknown })?.name
      const inputSchema = (entry as { inputSchema?: unknown })?.inputSchema
      const check = collectHeaderAnnotations(inputSchema)
      if (!check.valid) {
        this.#logger.warn('Excluding tool with invalid x-mcp-header annotation', {
          tool: typeof name === 'string' ? name : undefined,
          errors: check.errors,
        })
        continue
      }
      if (typeof name === 'string') {
        this.#toolAnnotations.set(name, check.annotations)
      }
      kept.push(entry)
    }
    return kept
  }

  async #refreshToolAnnotations(version: string | null, requestMeta: unknown): Promise<boolean> {
    const headers = this.#baseHeaders(version, version)
    headers['Mcp-Method'] = 'tools/list'

    const meta: Record<string, unknown> =
      requestMeta != null && typeof requestMeta === 'object'
        ? { ...(requestMeta as Record<string, unknown>) }
        : {}
    if (
      version != null &&
      isSupportedProtocolVersion(version) &&
      PROTOCOLS[version].requiresRequestMeta
    ) {
      meta[META_PROTOCOL_VERSION] = version
    }
    const params: Record<string, unknown> = Object.keys(meta).length > 0 ? { _meta: meta } : {}

    const controller = new AbortController()
    const timeoutID = setTimeout(() => controller.abort(), this.#refreshTimeout)
    this.#untrackedControllers.add(controller)
    const refreshID = `mokei-internal:tools/list:${++this.#internalRequestCount}`
    try {
      const response = await this.#send({
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: refreshID,
          method: 'tools/list',
          params,
        }),
        signal: controller.signal,
        [REQUEST_TIMEOUT]: this.#refreshTimeout,
      } as TimedRequestInit)
      if (!response.ok) {
        return false
      }
      this.#retryRefusedStream()
      const tools = toolsOf(await readRefreshResponse(response, refreshID))
      if (!Array.isArray(tools)) {
        return false
      }
      this.#cacheToolAnnotations(tools)
      return true
    } catch {
      return false
    } finally {
      clearTimeout(timeoutID)
      this.#untrackedControllers.delete(controller)
    }
  }

  async #retryAfterSchemaRefresh(
    message: ClientMessage,
    sentParamHeaders: Record<string, string>,
  ): Promise<boolean> {
    const requestMeta = (message as { params?: { _meta?: unknown } }).params?._meta
    if (
      !(await this.#refreshToolAnnotations(
        this.#declaredVersion(message) ?? this.#protocolVersion,
        requestMeta,
      ))
    ) {
      return false
    }
    const name = (message as { params?: { name?: unknown } }).params?.name
    if (typeof name !== 'string') {
      return false
    }
    const annotations = this.#toolAnnotations.get(name)
    if (annotations == null) {
      return false
    }
    let fresh: Record<string, string>
    try {
      const args = (message as { params?: { arguments?: unknown } }).params?.arguments
      fresh = buildParamHeaders(
        annotations,
        args != null && typeof args === 'object' ? (args as Record<string, unknown>) : undefined,
      )
    } catch {
      return false
    }
    if (sameParamHeaders(fresh, sentParamHeaders)) {
      return false
    }
    await this.#sendMessage(message, true)
    return true
  }

  #toolAnnotations = new Map<string, Array<HeaderAnnotation>>()
  #protocolVersion: string | null
  #logger: Logger
  #fetch: FetchLike
  #interactive: boolean

  constructor(params: HTTPTransportParams) {
    if (params.fetchMiddleware) {
      const auth = params.auth
      const authSetsAuthorization =
        auth != null &&
        (auth.type !== 'header' ||
          (auth.name != null && auth.name.toLowerCase() === 'authorization'))
      const headerSetsAuthorization =
        params.headers != null &&
        Object.keys(params.headers).some((k) => k.toLowerCase() === 'authorization')
      if (authSetsAuthorization || headerSetsAuthorization) {
        throw new Error(
          'Static `auth`/`headers` setting `Authorization` and `fetchMiddleware` are mutually exclusive (both set Authorization)',
        )
      }
    }

    const [readable, controller] = createReadable<ServerMessage>()
    const writable = writeTo<ClientMessage>(async (message) => {
      await this.#sendMessage(message)
    })
    super({ stream: { readable, writable } })
    this.#controller = controller
    this.#url = params.url
    this.#headers = buildHTTPHeaders({ headers: params.headers, auth: params.auth })
    this.#timeout = params.timeout ?? DEFAULT_HTTP_TIMEOUT
    this.#refreshTimeout = params.refreshTimeout ?? DEFAULT_HTTP_REFRESH_TIMEOUT
    this.#protocolVersion = params.protocolVersionHeader ?? null
    this.#interactive = params.interactive ?? true
    this.#logger = params.logger ?? getMokeiLogger('http-client')
    this.#runtime = params.runtime ?? createRuntime()
    const baseFetch = withRequestTimeout(
      withCredentialRedirectGuard(
        (url, init) => this.#rawFetch(this.#runtime.fetch, url, init),
        Object.keys(this.#headers),
      ),
    )
    this.#fetch = params.fetchMiddleware ? params.fetchMiddleware(baseFetch) : baseFetch
  }

  setInteractive(value: boolean): void {
    this.#interactive = value
  }

  #send(init: RequestInit, background = false): Promise<Response> {
    const interaction: RequestInteraction = background || !this.#interactive ? 'never' : 'allowed'
    return this.#fetch(this.#url, { ...init, [REQUEST_INTERACTION]: interaction } as RequestInit)
  }

  async #rawFetch(
    fetch: (url: string, init?: RequestInit) => Promise<Response>,
    url: string,
    init?: RequestInit,
  ): Promise<Response> {
    try {
      return await fetch(url, init)
    } catch (error) {
      if (!this.#disposed && init?.signal?.aborted !== true && isSameURL(url, this.#url)) {
        // biome-ignore lint/style/useErrorCause: the cause travels in the params object
        throw new NetworkError({ url: this.#url, cause: error })
      }
      throw error
    }
  }

  get connectionEvents(): EventEmitter<{ connection: ConnectionEvent }> {
    return this.#connectionEvents
  }

  get sessionID(): string | null {
    return this.#sessionID
  }

  get lastEventID(): string | null {
    return this.#lastEventID
  }

  get retryMs(): number | null {
    return this.#retryMs
  }

  get streamEvents(): EventEmitter<{ closed: { requestID: RequestID; error?: Error } }> {
    return this.#streamEvents
  }

  #failRequest({ requestID, code, errorMessage, failure }: FailRequestParams): void {
    if (requestID == null) {
      this.#logger.warn('Outgoing frame without a tracked exchange failed', { error: errorMessage })
      return
    }
    if (this.#controller == null) {
      return
    }
    try {
      this.#controller.enqueue({
        jsonrpc: '2.0',
        id: requestID,
        error:
          failure == null
            ? { code, message: errorMessage }
            : { code, message: errorMessage, data: brandTransportFailure({}, failure) },
      } as unknown as ServerMessage)
    } catch {}
  }

  #declaredVersion(message: ClientMessage): string | null {
    const params = (message as { params?: unknown }).params
    if (params == null || typeof params !== 'object') {
      return null
    }
    const meta = (params as Record<string, unknown>)._meta
    if (meta == null || typeof meta !== 'object') {
      return null
    }
    const version = (meta as Record<string, unknown>)[META_PROTOCOL_VERSION]
    return typeof version === 'string' ? version : null
  }

  #baseHeaders(
    headerVersion: string | null,
    sessionVersion: string | null,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.#headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    if (headerVersion != null) {
      headers['MCP-Protocol-Version'] = headerVersion
    }
    if (this.#sessionID && hasSession(sessionVersion)) {
      headers['Mcp-Session-Id'] = this.#sessionID
    }
    return headers
  }

  async #sendMessage(message: ClientMessage, retried = false): Promise<void> {
    const rawID = (message as { id?: unknown }).id
    const requestID: string | number | null =
      typeof rawID === 'string' || typeof rawID === 'number' ? rawID : null
    const trackedID = requestID != null && 'method' in message ? requestID : null

    if (this.#disposed) {
      this.#failRequest({
        requestID: trackedID,
        code: INTERNAL_ERROR_CODE,
        errorMessage: 'Transport is disposed',
      })
      return
    }

    if (
      'method' in message &&
      message.method === 'notifications/cancelled' &&
      typeof (message as { params?: { requestId?: unknown } }).params?.requestId !== 'undefined'
    ) {
      const cancelledID = (message as { params: { requestId: string | number } }).params.requestId
      const entry = this.#exchangeControllers.get(cancelledID)
      if (entry?.cancellable) {
        entry.cancelled = true
        entry.controller.abort()
      }
    }

    const declaredVersion = this.#declaredVersion(message)
    const headerVersion = declaredVersion ?? this.#protocolVersion

    const headers: Record<string, string> = this.#baseHeaders(headerVersion, declaredVersion)
    let sentParamHeaders: Record<string, string> = {}

    if ('method' in message && typeof message.method === 'string') {
      headers['Mcp-Method'] = message.method
      const nameSourceField = MCP_NAME_HEADER_SOURCE.get(message.method)
      const params = (message as { params?: Record<string, unknown> }).params
      const nameValue = nameSourceField == null ? undefined : params?.[nameSourceField]
      if (typeof nameValue === 'string') {
        headers['Mcp-Name'] = encodeHeaderValue(nameValue)
      }
      if (requestID != null) {
        this.#pendingMethods.set(requestID, message.method)
      }
      if (message.method === 'tools/call' && typeof nameValue === 'string') {
        const annotations = this.#toolAnnotations.get(nameValue)
        if (annotations != null) {
          try {
            const args = (message as { params?: { arguments?: unknown } }).params?.arguments
            sentParamHeaders = buildParamHeaders(
              annotations,
              args != null && typeof args === 'object'
                ? (args as Record<string, unknown>)
                : undefined,
            )
            Object.assign(headers, sentParamHeaders)
          } catch (error) {
            if (requestID != null) {
              this.#pendingMethods.delete(requestID)
            }
            this.#failRequest({
              requestID,
              code: INTERNAL_ERROR_CODE,
              errorMessage: `Failed to encode request headers: ${error instanceof Error ? error.message : String(error)}`,
            })
            return
          }
        }
      }
    }

    const controller = new AbortController()
    if (trackedID != null) {
      this.#exchangeControllers.set(trackedID, {
        cancelled: false,
        cancellable: !hasSession(declaredVersion),
        controller,
      })
    } else {
      this.#untrackedControllers.add(controller)
    }

    let response: Response
    try {
      response = await this.#send(
        {
          method: 'POST',
          headers,
          body: JSON.stringify(message),
          signal: controller.signal,
          [REQUEST_TIMEOUT]: this.#timeout,
        } as TimedRequestInit,
        'method' in message && message.method === 'subscriptions/listen',
      )
    } catch (error) {
      const entry = trackedID == null ? undefined : this.#exchangeControllers.get(trackedID)
      this.#releaseController(trackedID, controller)
      if (entry?.cancelled) {
        return
      }
      const isListen = 'method' in message && message.method === 'subscriptions/listen'
      let failure: TransportFailure | undefined
      if (error instanceof NetworkError) {
        failure = { kind: 'network' }
        this.#listenFailures = isListen ? this.#listenFailures + 1 : 0
        if (!isListen || this.#listenFailures >= 2) {
          this.#connectionEvents.fire('connection', { type: 'failed', error })
        }
      } else if (error instanceof RequestTimeoutError) {
        failure = { kind: 'timeout' }
      } else if (error instanceof AuthRequiredError) {
        failure = { kind: 'auth-required' }
      }
      const reason =
        error instanceof RequestTimeoutError || controller.signal.aborted
          ? `Request timed out after ${this.#timeout}ms`
          : `Request failed: ${error instanceof Error ? error.message : String(error)}`
      this.#failRequest({
        requestID: trackedID,
        code: INTERNAL_ERROR_CODE,
        errorMessage: reason,
        failure,
      })
      return
    }

    this.#listenFailures = 0
    const newSessionID = response.headers.get('Mcp-Session-Id')
    if (newSessionID) {
      this.#sessionID = newSessionID
    }

    if (response.status === 404 && this.#sessionID != null) {
      this.#sessionID = null
      this.#releaseController(trackedID, controller)
      this.#failRequest({
        requestID: trackedID,
        code: SESSION_EXPIRED_CODE,
        errorMessage: SESSION_EXPIRED_MESSAGE,
        failure: {
          kind: 'session-expired',
        },
      })
      this.#connectionEvents.fire('connection', { type: 'session-expired' })
      return
    }

    if (!response.ok) {
      let errorText = ''
      try {
        errorText = await response.text()
      } catch {}
      const wasCancelled =
        trackedID != null && this.#exchangeControllers.get(trackedID)?.cancelled === true
      this.#releaseController(trackedID, controller)
      const carried = parseJSONRPCError(errorText, trackedID)
      if (carried != null) {
        if (
          !retried &&
          !wasCancelled &&
          'method' in message &&
          message.method === 'tools/call' &&
          isParamHeaderMismatch(carried) &&
          (await this.#retryAfterSchemaRefresh(message, sentParamHeaders))
        ) {
          return
        }
        try {
          this.#controller?.enqueue(
            (response.status === 401
              ? brandCarriedError(carried, { kind: 'http', status: 401 })
              : carried) as unknown as ServerMessage,
          )
        } catch {}
        return
      }
      this.#failRequest({
        requestID: trackedID,
        code: INTERNAL_ERROR_CODE,
        errorMessage: `HTTP ${response.status}: ${errorText}`,
        failure: {
          kind: 'http',
          status: response.status,
        },
      })
      return
    }

    const method = 'method' in message ? message.method : undefined
    if (method !== 'initialize' && method !== 'notifications/initialized') {
      this.#retryRefusedStream()
    }
    const contentType = response.headers.get('Content-Type') ?? ''

    if (contentType.includes('application/json')) {
      let text: string
      try {
        text = await response.text()
      } catch (cause) {
        const wasCancelled =
          trackedID != null && this.#exchangeControllers.get(trackedID)?.cancelled === true
        this.#releaseController(trackedID, controller)
        if (wasCancelled || this.#disposed || controller.signal.aborted) {
          return
        }
        if (cause instanceof Error && cause.name === 'AbortError') {
          this.#failRequest({
            requestID: trackedID,
            code: INTERNAL_ERROR_CODE,
            errorMessage: 'Request was aborted',
          })
          return
        }
        const error = new NetworkError({ url: this.#url, cause })
        this.#connectionEvents.fire('connection', { type: 'failed', error })
        this.#failRequest({
          requestID: trackedID,
          code: INTERNAL_ERROR_CODE,
          errorMessage: `Request failed: ${error.message}`,
          failure: {
            kind: 'network',
          },
        })
        return
      }
      const received = parseJSON(text)
      const isMessage = isServerMessage(received)
      const isReply = isMessage && isReplyTo(received, trackedID)
      const isExpected = isMessage && (isReply || trackedID == null || 'method' in received)
      const isDelivered = isExpected && this.#deliver(received)
      this.#releaseController(trackedID, controller)
      if (!isDelivered || (trackedID != null && !isReply)) {
        this.#failRequest({
          requestID: trackedID,
          code: INTERNAL_ERROR_CODE,
          errorMessage: received === undefined ? 'Invalid JSON in response' : INVALID_MESSAGE,
        })
      }
    } else if (contentType.includes('text/event-stream')) {
      void this.#handleSSEResponse(response, trackedID)
        .catch((error) => {
          if (trackedID != null && this.#exchangeControllers.get(trackedID)?.cancelled) {
            return
          }
          this.#logger.warn('SSE response stream failed', {
            error: error instanceof Error ? error.message : String(error),
          })
        })
        .finally(() => {
          this.#releaseController(trackedID, controller)
        })
    } else {
      this.#releaseController(trackedID, controller)
      if (trackedID != null && response.status !== 202) {
        void response.body?.cancel().catch(() => {})
        this.#failRequest({
          requestID: trackedID,
          code: INTERNAL_ERROR_CODE,
          errorMessage: 'No message in response',
        })
      }
    }

    if (method === 'notifications/initialized' && this.#sessionID) {
      this.#refusalReported = false
      this.#lastRefusedRetryAt = null
      this.#getFailures = 0
      this.#openGETStream()
    }
  }

  #isPending(id: unknown): boolean {
    return (typeof id === 'string' || typeof id === 'number') && this.#pendingMethods.has(id)
  }

  #deliver(message: ServerMessage): boolean {
    try {
      this.#controller?.enqueue(this.#handleIncoming(message))
      return true
    } catch {
      return false
    }
  }

  #handleIncoming(message: ServerMessage): ServerMessage {
    if ('method' in message) {
      return message
    }
    const id = (message as { id?: unknown }).id
    if (typeof id !== 'string' && typeof id !== 'number') {
      return message
    }
    const method = this.#pendingMethods.get(id)
    if (method == null) {
      return message
    }
    this.#clearExchange(id)
    if (method === 'initialize') {
      const version = (message as { result?: { protocolVersion?: unknown } }).result
        ?.protocolVersion
      if (typeof version === 'string') {
        this.#protocolVersion = version
      }
      return message
    }
    if (method !== 'tools/list') {
      return message
    }
    const result = (message as { result?: { tools?: unknown } }).result
    const tools = result?.tools
    if (!Array.isArray(tools)) {
      return message
    }
    const kept = this.#cacheToolAnnotations(tools)
    if (kept.length === tools.length) {
      return message
    }
    return { ...message, result: { ...result, tools: kept } } as ServerMessage
  }

  #emitStreamClosed(params: {
    trackedID: string | number | null
    terminalSeen: boolean
    invalidSeen: boolean
    error?: Error
  }): void {
    const { trackedID, terminalSeen, invalidSeen, error } = params
    if (trackedID == null || terminalSeen || this.#disposed) {
      return
    }
    if (this.#exchangeControllers.get(trackedID)?.cancelled) {
      return
    }
    this.#streamEvents.fire(
      'closed',
      error ? { requestID: trackedID, error } : { requestID: trackedID },
    )
    if (invalidSeen) {
      this.#failRequest({
        requestID: trackedID,
        code: INTERNAL_ERROR_CODE,
        errorMessage: INVALID_MESSAGE,
      })
    }
  }

  async #handleSSEResponse(
    response: Response,
    trackedID: string | number | null = null,
  ): Promise<void> {
    const stream = parseServerSentEvents(response)
    const reader = stream.getReader()
    let terminalSeen = false
    let invalidSeen = false

    try {
      while (true) {
        const { done, value: event } = await reader.read()
        if (done) break

        if (event.lastEventId) {
          this.#lastEventID = event.lastEventId
        }
        if (event.retry != null) {
          this.#retryMs = event.retry
        }
        if (event.data && event.data.trim() !== '') {
          const message = parseJSON(event.data)
          if (!isServerMessage(message)) {
            invalidSeen = true
            continue
          }
          const isReply = isReplyTo(message, trackedID)
          if (isReply) {
            terminalSeen = true
          } else if (!('method' in message) && !this.#isPending(message.id)) {
            invalidSeen = true
          }
          if (!this.#deliver(message) && isReply) {
            this.#failRequest({
              requestID: trackedID,
              code: INTERNAL_ERROR_CODE,
              errorMessage: INVALID_MESSAGE,
            })
          }
        }
      }
      this.#emitStreamClosed({ trackedID, terminalSeen, invalidSeen })
    } catch (error) {
      this.#emitStreamClosed({
        trackedID,
        terminalSeen,
        invalidSeen,
        error: error instanceof Error ? error : new Error(String(error)),
      })
      throw error
    } finally {
      reader.releaseLock()
    }
  }

  #refuseStream(status: RefusalStatus): void {
    this.#getRefused = true
    if (!this.#refusalReported) {
      this.#refusalReported = true
      this.#connectionEvents.fire('connection', { type: 'stream-refused', status })
    }
  }

  #retryRefusedStream(): void {
    if (!this.#getRefused || this.#disposed || !this.#sessionID) return
    const now = this.#runtime.monotonicNow()
    if (this.#lastRefusedRetryAt != null && now - this.#lastRefusedRetryAt < MAX_GET_RECONNECT_MS) {
      return
    }

    this.#lastRefusedRetryAt = now
    this.#openGETStream()
  }

  #openGETStream(): void {
    if (this.#disposed) return

    this.#getRefused = false
    this.#getStreamAbortController?.abort()

    this.#getStreamAbortController = new AbortController()

    void this.#runGETStream(this.#getStreamAbortController.signal)
  }

  async #runGETStream(signal: AbortSignal): Promise<void> {
    let attempt = 0
    while (!this.#disposed && !signal.aborted) {
      try {
        const headers: Record<string, string> = {
          ...this.#headers,
          Accept: 'text/event-stream',
        }
        if (this.#protocolVersion != null) {
          headers['MCP-Protocol-Version'] = this.#protocolVersion
        }
        const sessionID = this.#sessionID
        if (sessionID) {
          headers['Mcp-Session-Id'] = sessionID
        }
        if (this.#lastEventID) {
          headers['Last-Event-ID'] = this.#lastEventID
        }

        const response = await this.#send({ method: 'GET', headers, signal }, true)
        if (this.#disposed || signal.aborted) return
        this.#getFailures = 0

        if (response.status === 405 || response.status === 404) {
          if (response.status === 404 && sessionID != null && sessionID === this.#sessionID) {
            this.#sessionID = null
            this.#connectionEvents.fire('connection', { type: 'session-expired' })
          }
          return
        }
        const { status } = response
        if (status === 400 || status === 401 || status === 403) {
          void response.body?.cancel().catch(() => {})
          this.#refuseStream(status)
          return
        }
        if (!response.ok) {
          throw new Error(`GET stream HTTP ${response.status}`)
        }

        if (
          response.body &&
          response.headers.get('Content-Type')?.toLowerCase().includes('text/event-stream')
        ) {
          this.#refusalReported = false
        }
        attempt = 0
        await this.#handleSSEResponse(response)
      } catch (error) {
        if (this.#disposed || signal.aborted) {
          return
        }
        if (error instanceof AuthRequiredError) {
          this.#refuseStream(401)
          return
        }
        if (error instanceof NetworkError) {
          this.#getFailures += 1
          if (this.#getFailures === 2) {
            this.#connectionEvents.fire('connection', { type: 'failed', error })
          }
        }
        this.#logger.warn('GET notification stream disconnected; will reconnect', {
          error: error instanceof Error ? error.message : String(error),
        })
      }

      if (this.#disposed || signal.aborted) {
        return
      }

      const base = Math.max(MIN_GET_RECONNECT_MS, this.#retryMs ?? DEFAULT_GET_RECONNECT_BASE_MS)
      const delay = Math.min(MAX_GET_RECONNECT_MS, base * 2 ** attempt)
      attempt += 1
      await this.#sleep(delay, signal)
    }
  }

  #sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve()
        return
      }
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  async dispose(params?: DisposeHTTPTransportParams): Promise<void> {
    if (this.#disposed) return
    const terminateSession =
      (params as DisposeHTTPTransportParams | null | undefined)?.terminateSession !== false
    this.#disposed = true

    if (this.#getStreamAbortController) {
      this.#getStreamAbortController.abort()
      this.#getStreamAbortController = null
    }

    for (const entry of this.#exchangeControllers.values()) {
      entry.cancelled = true
      entry.controller.abort()
    }

    for (const controller of this.#untrackedControllers) {
      controller.abort()
    }

    if (this.#sessionID && terminateSession) {
      try {
        const headers: Record<string, string> = {
          ...this.#headers,
          'Mcp-Session-Id': this.#sessionID,
        }
        if (this.#protocolVersion != null) {
          headers['MCP-Protocol-Version'] = this.#protocolVersion
        }
        await this.#send({
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(DEFAULT_DISPOSE_TIMEOUT),
        })
      } catch {}
    }

    if (this.#controller) {
      try {
        this.#controller.close()
      } catch {}
    }

    await super.dispose()
  }
}

export type CreateHTTPClientParams = HTTPTransportParams &
  Omit<ClientParams, 'transport' | 'protocolVersion'> & {
    protocolVersion: ProtocolVersion | 'auto'
    clientCredentials?: ClientCredentialsConfig
  }

const HTTP_TRANSPORT_PARAM_KEYS = {
  url: true,
  headers: true,
  auth: true,
  timeout: true,
  refreshTimeout: true,
  logger: true,
  protocolVersionHeader: true,
  fetchMiddleware: true,
  interactive: true,
  runtime: true,
} satisfies Record<keyof HTTPTransportParams, true>

export function createHTTPClient<T extends ContextTypes = UnknownContextTypes>(
  params: CreateHTTPClientParams,
): ContextClient<T> {
  const { clientCredentials, ...rest } = params
  const transportParams: Record<string, unknown> = {}
  const clientParams: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rest)) {
    if (key in HTTP_TRANSPORT_PARAM_KEYS) {
      transportParams[key] = value
    } else {
      clientParams[key] = value
    }
  }
  const { fetchMiddleware, oauthClientCredentials } = resolveClientCredentials({
    clientCredentials,
    fetchMiddleware: params.fetchMiddleware,
    runtime: params.runtime,
  })
  if (fetchMiddleware != null) transportParams.fetchMiddleware = fetchMiddleware
  if (oauthClientCredentials) clientParams.oauthClientCredentials = true
  const transport = new HTTPTransport(transportParams as HTTPTransportParams)
  return new ContextClient<T>({
    ...(clientParams as Omit<ClientParams, 'transport'>),
    transport: transport as ClientTransport,
  })
}
