import { Transport } from '@enkaku/transport'
import {
  type ClientMessage,
  ENVELOPE_VIOLATION,
  INVALID_PARAMS,
  META_PROTOCOL_VERSION,
  MISSING_REQUIRED_CLIENT_CAPABILITY,
  type ServerMessage,
  UNSUPPORTED_PROTOCOL_VERSION,
} from '@mokei/context-protocol'
import type { ContextServer, ServerTransport } from '@mokei/context-server'
import { getMokeiLogger, type Logger } from '@mokei/logger'

import { createSSEStream, SSE_RESPONSE_HEADERS } from './sse-stream.js'
import { SSEWriter } from './sse-writer.js'

export const BAD_REQUEST_CODES: ReadonlySet<number> = new Set([
  MISSING_REQUIRED_CLIENT_CAPABILITY,
  UNSUPPORTED_PROTOCOL_VERSION,
])

function isEnvelopeFailure(error: { code?: unknown; data?: unknown }): boolean {
  if (error.code === INVALID_PARAMS) {
    return (
      error.data != null &&
      typeof error.data === 'object' &&
      (error.data as Record<string, unknown>)[ENVELOPE_VIOLATION] === true
    )
  }
  return typeof error.code === 'number' && BAD_REQUEST_CODES.has(error.code)
}

export const DEFAULT_STATELESS_TIMEOUT_MS = 30_000

export function readRequestProtocolVersion(body: Record<string, unknown>): string | null {
  const params = body.params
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

/** @internal */
export type HeldExchange = {
  onStart?: (teardown: () => void) => void
  onEnd?: (teardown: () => void) => void
}

export type StatelessExchangeParams = {
  message: ClientMessage
  requestID: string | number | null
  createServer: (transport: ServerTransport) => ContextServer
  authorize?: (server: ContextServer) => Response | null
  /** @internal */
  hold?: (server: ContextServer) => HeldExchange | Response | null
  replayBufferSize: number
  timeoutMs: number
  signal?: AbortSignal
  onStart?: (teardown: () => void) => void
  onEnd?: (teardown: () => void) => void
  logger?: Logger
}

export function runStatelessExchange(params: StatelessExchangeParams): Promise<Response> {
  const {
    message,
    requestID,
    createServer,
    authorize,
    hold,
    replayBufferSize,
    timeoutMs,
    signal,
    onStart,
    onEnd,
    logger = getMokeiLogger('http-server'),
  } = params

  if (signal?.aborted) {
    return Promise.resolve(new Response(null, { status: 499 }))
  }

  let controller!: ReadableStreamDefaultController<ClientMessage>
  const readable = new ReadableStream<ClientMessage>({
    start(c) {
      controller = c
    },
  })

  let sse: SSEWriter | null = null
  let settled = false
  let finished = false
  let server: ContextServer | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let tracking: HeldExchange = { onStart, onEnd }

  let resolveResponse!: (response: Response) => void
  const response = new Promise<Response>((resolve) => {
    resolveResponse = resolve
  })

  function settle(value: Response): void {
    if (settled) {
      return
    }
    settled = true
    if (timer != null) {
      clearTimeout(timer)
      timer = null
    }
    resolveResponse(value)
  }

  function finish(): void {
    if (finished) {
      return
    }
    finished = true
    if (timer != null) {
      clearTimeout(timer)
      timer = null
    }
    signal?.removeEventListener('abort', onAbort)
    sse?.close()
    try {
      controller.close()
    } catch {}
    void server?.dispose().catch(() => {})
    settle(new Response(null, { status: 503 }))
    tracking.onEnd?.(finish)
  }

  function onAbort(): void {
    finish()
  }

  const writable = new WritableStream<ServerMessage>({
    async write(outgoing) {
      try {
        const record = outgoing as unknown as Record<string, unknown>
        const isOwnResponse = requestID != null && record.id === requestID && !('method' in record)

        let writer = sse
        if (writer == null) {
          if (finished) {
            return
          }
          if (isOwnResponse) {
            const error = record.error as { code?: unknown; data?: unknown } | undefined
            if (error != null && isEnvelopeFailure(error)) {
              settle(
                new Response(JSON.stringify(outgoing), {
                  status: 400,
                  headers: { 'Content-Type': 'application/json' },
                }),
              )
              finish()
              return
            }
          }
          const stream = createSSEStream()
          writer = new SSEWriter({
            writable: stream.writable,
            release: stream.release,
            streamID: `stateless-${requestID ?? 'notification'}`,
            replayBufferSize,
            logger,
          })
          sse = writer
          settle(new Response(stream.readable, { status: 200, headers: SSE_RESPONSE_HEADERS }))
          await writer.writePrimingEvent()
        }

        await writer.writeEvent({ data: JSON.stringify(outgoing) })
        if (isOwnResponse) {
          finish()
        }
      } catch (error) {
        finish()
        throw error
      }
    },
    close() {
      finish()
    },
    abort() {
      finish()
    },
  })

  const transport = new Transport<ClientMessage, ServerMessage>({
    stream: { readable, writable },
  })

  try {
    server = createServer(transport as ServerTransport)
  } catch {
    finish()
    return Promise.resolve(new Response('Server initialization failed', { status: 500 }))
  }

  if (requestID == null) {
    finish()
    return Promise.resolve(new Response(null, { status: 202 }))
  }

  const denied = authorize?.(server)
  if (denied != null) {
    finish()
    return Promise.resolve(denied)
  }

  const held = hold?.(server) ?? null
  if (held instanceof Response) {
    finish()
    return Promise.resolve(held)
  }
  if (held != null) {
    tracking = held
  }

  signal?.addEventListener('abort', onAbort, { once: true })
  tracking.onStart?.(finish)

  if (held == null) {
    timer = setTimeout(() => {
      settle(new Response('Request timed out', { status: 504 }))
      finish()
    }, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref()
    }
  }

  controller.enqueue(message)

  return response
}
