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

/**
 * JSON-RPC codes the spec maps to HTTP `400` (specification/2026-07-28/basic/transports). A
 * `'auto'` client reads a `400` body to tell a `2026-07-28` server from `2025-11-25`, so these must
 * be a real `400`, not tunnelled in a `200` SSE stream. `isEnvelopeFailure` is the actual
 * predicate.
 */
export const BAD_REQUEST_CODES: ReadonlySet<number> = new Set([
  MISSING_REQUIRED_CLIENT_CAPABILITY,
  UNSUPPORTED_PROTOCOL_VERSION,
])

/**
 * `INVALID_PARAMS` is not in {@link BAD_REQUEST_CODES}: `ContextServer` raises it both for an
 * envelope violation (HTTP `400`) and for application errors (`200` with a JSON-RPC error). They
 * are told apart by the structured {@link ENVELOPE_VIOLATION} marker `#resolveProtocol` sets on
 * `data`, not by message text, which another package could match by accident.
 */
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

/** How long a stateless exchange waits for its server to write anything at all. */
export const DEFAULT_STATELESS_TIMEOUT_MS = 30_000

/**
 * Reads the revision a request declares in `_meta`, which (not the header) selects the stateless
 * path: it is what `ContextServer` resolves from, so they cannot disagree.
 */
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

/**
 * Tracking of a stateless exchange served held open (a streaming extension method).
 *
 * @internal
 */
export type HeldExchange = {
  onStart?: (teardown: () => void) => void
  onEnd?: (teardown: () => void) => void
}

export type StatelessExchangeParams = {
  message: ClientMessage
  /**
   * The frame's `id`, or `null` for a notification. Says nothing about kind: a response would also
   * carry one, but is unreachable here (routing requires `params._meta`).
   */
  requestID: string | number | null
  createServer: (transport: ServerTransport) => ContextServer
  /**
   * Runs once the server is built, before dispatch. A returned `Response` answers instead (`403
   * insufficient_scope`); `null` proceeds.
   */
  authorize?: (server: ContextServer) => Response | null
  /**
   * Runs after `authorize`, once the server is built. A {@link HeldExchange} serves the request
   * held
   * (no deadline, reports to its `onStart`/`onEnd`); a `Response` refuses it; `null` serves as
   * usual.
   *
   * @internal
   */
  hold?: (server: ContextServer) => HeldExchange | Response | null
  replayBufferSize: number
  timeoutMs: number
  /**
   * The request's abort signal is the cancellation channel: with no session a
   * `notifications/cancelled`
   * on another POST cannot prove it owns the id (ids are per-client), so only hang-up counts.
   */
  signal?: AbortSignal
  /**
   * Called with the teardown function once running and again when it ends, so the handler can end
   * in-flight exchanges on shutdown. Opaque and unkeyed: no client input can name it.
   */
  onStart?: (teardown: () => void) => void
  onEnd?: (teardown: () => void) => void
  /** Optional logger (defaults to the `mokei:http-server` logger) */
  logger?: Logger
}

/**
 * Runs one `2026-07-28` request against a throwaway `ContextServer`. Shape is decided by its
 * *first* write: `400`-worthy conditions precede any handler; else SSE opens at once.
 */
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
    // The client is already gone: standing a server up for it would only create work to
    // tear straight back down.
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
    } catch {
      // Already closed by a concurrent finish(); nothing to release.
    }
    void server?.dispose().catch(() => {
      // The exchange is over either way; a dispose failure has nobody to report to.
    })
    // Settle unconditionally: if the exchange ends with nothing written (hang-up, dispose),
    // awaiters would hang until timeout. No-op once a real answer settled, so `503` is only seen
    // when no client is left to read it.
    settle(new Response(null, { status: 503 }))
    tracking.onEnd?.(finish)
  }

  function onAbort(): void {
    finish()
  }

  const writable = new WritableStream<ServerMessage>({
    async write(outgoing) {
      // Every path must reach `finish()`, throwing ones included: `settle()` clears the timeout, so
      // an unserializable payload (a `BigInt`) or faulted SSE writer would otherwise leak the
      // server and a concurrency-cap slot. The error is rethrown unchanged.
      try {
        const record = outgoing as unknown as Record<string, unknown>
        const isOwnResponse = requestID != null && record.id === requestID && !('method' in record)

        // Held in a local: `sse` is a closure variable from an enclosing scope, which
        // TypeScript will not keep narrowed across the assignment below.
        let writer = sse
        if (writer == null) {
          if (finished) {
            // Already torn down and answered: a new SSE stream would never be read.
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
          // `replayBufferSize` is passed through rather than zeroed: `SSEWriter`'s ring
          // buffer indexes modulo its size, so 0 would produce a NaN index. Nothing replays
          // a stateless exchange -- the buffer is simply unused.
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
    // A borrower disposes itself on abrupt stream end, closing the writer: finish the exchange.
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
    // Id-less (a notification): acknowledged, never dispatched; the throwaway server holds no state
    // worth mutating.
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

  // No deadline: only its handler, client hang-up, or shutdown ends it.
  if (held == null) {
    timer = setTimeout(() => {
      settle(new Response('Request timed out', { status: 504 }))
      finish()
    }, timeoutMs)
    // Must not hold the process open.
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref()
    }
  }

  controller.enqueue(message)

  return response
}
