import { Transport } from '@enkaku/transport'
import {
  type ClientMessage,
  ENVELOPE_VIOLATION,
  INVALID_PARAMS,
  type ServerMessage,
} from '@mokei/context-protocol'
import type { ContextServer, ServerTransport, SubscriptionHub } from '@mokei/context-server'
import { getMokeiLogger, type Logger } from '@mokei/logger'
import { createRuntime, type Runtime } from '@sozai/runtime'

import { createSSEStream, SSE_RESPONSE_HEADERS } from './sse-stream.js'
import { SSEWriter } from './sse-writer.js'
import { BAD_REQUEST_CODES } from './stateless.js'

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

export type SubscriptionExchangeParams = {
  message: ClientMessage
  requestID: string | number | null
  createServer: (params: {
    transport: ServerTransport
    subscriptionHub: SubscriptionHub
    connectionID: string
  }) => ContextServer
  subscriptionHub: SubscriptionHub
  replayBufferSize: number
  runtime?: Partial<Runtime>
  signal?: AbortSignal
  onStart?: (teardown: () => void) => void
  onEnd?: (teardown: () => void) => void
  logger?: Logger
}

export function runSubscriptionExchange(params: SubscriptionExchangeParams): Promise<Response> {
  const {
    message,
    requestID,
    createServer,
    subscriptionHub,
    replayBufferSize,
    runtime: runtimeOverrides,
    signal,
    onStart,
    onEnd,
    logger = getMokeiLogger('http-server'),
  } = params

  if (signal?.aborted) {
    return Promise.resolve(new Response(null, { status: 499 }))
  }

  const runtime = createRuntime(runtimeOverrides)
  const connectionID = runtime.getRandomID()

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

  let resolveResponse!: (response: Response) => void
  const response = new Promise<Response>((resolve) => {
    resolveResponse = resolve
  })

  function settle(value: Response): void {
    if (settled) {
      return
    }
    settled = true
    resolveResponse(value)
  }

  function finish(): void {
    if (finished) {
      return
    }
    finished = true
    signal?.removeEventListener('abort', onAbort)
    sse?.close()
    try {
      controller.close()
    } catch {}
    void server?.dispose().catch(() => {})
    settle(new Response(null, { status: 503 }))
    onEnd?.(finish)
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
            streamID: `subscription-${requestID ?? 'notification'}`,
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
    server = createServer({
      transport: transport as ServerTransport,
      subscriptionHub,
      connectionID,
    })
  } catch {
    finish()
    return Promise.resolve(new Response('Server initialization failed', { status: 500 }))
  }

  if (requestID == null) {
    finish()
    return Promise.resolve(new Response(null, { status: 202 }))
  }

  signal?.addEventListener('abort', onAbort, { once: true })
  onStart?.(finish)

  controller.enqueue(message)

  return response
}
