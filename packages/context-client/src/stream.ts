import { EVENTS_ERROR, type ServerNotification } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'

import { type ContextClient, streamExchangeAccess } from './client.js'
import type { ContextTypes, UnknownContextTypes } from './types.js'

/** Default bound on the notifications an `openStream` consumer has not read yet. */
const DEFAULT_MAX_BUFFERED_NOTIFICATIONS = 1000

/** @internal */
export type OpenStreamOptions = {
  signal?: AbortSignal
  /** Max unread notifications before the request is cancelled with -32025; default 1000. */
  maxBufferedNotifications?: number
}

/** @internal */
export type OpenedStream<Result> = {
  notifications: ReadableStream<ServerNotification>
  result: Promise<Result>
}

/**
 * Sends a held streaming extension request; its notifications are exposed as a `ReadableStream`.
 *
 * @internal
 */
export function openStream<Result = unknown, T extends ContextTypes = UnknownContextTypes>(
  client: ContextClient<T>,
  method: string,
  params: Record<string, unknown>,
  options?: OpenStreamOptions,
): OpenedStream<Result> {
  const maxBuffered = options?.maxBufferedNotifications ?? DEFAULT_MAX_BUFFERED_NOTIFICATIONS
  if (!Number.isInteger(maxBuffered) || maxBuffered < 1) {
    throw new TypeError(
      `maxBufferedNotifications must be a positive integer, got ${String(maxBuffered)}`,
    )
  }
  const controller = new AbortController()
  const signal = options?.signal
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) {
    onAbort()
  } else {
    signal?.addEventListener('abort', onAbort, { once: true })
  }

  let sink: ReadableStreamDefaultController<ServerNotification> | undefined
  let finished = false
  const finish = (error?: Error) => {
    if (finished) return
    finished = true
    signal?.removeEventListener('abort', onAbort)
    try {
      if (error == null) sink?.close()
      else sink?.error(error)
    } catch {
      // Already closed or cancelled by the reader.
    }
  }

  const notifications = new ReadableStream<ServerNotification>(
    {
      start: (streamController) => {
        sink = streamController
      },
      cancel: (reason) => {
        finished = true
        signal?.removeEventListener('abort', onAbort)
        controller.abort(reason ?? new Error('Stream cancelled'))
      },
    },
    // With a zero high-water mark, `desiredSize` is minus the unread count.
    { highWaterMark: 0 },
  )

  const result = streamExchangeAccess(
    client,
    method,
    params,
    {
      onNotification: (notification) => {
        if (finished || sink == null) return
        if (-(sink.desiredSize ?? 0) >= maxBuffered) {
          const error = new RPCError({
            code: EVENTS_ERROR.RESOURCE_EXHAUSTED,
            message: `Stream consumer fell behind by more than ${maxBuffered} notifications`,
          })
          finish(error)
          controller.abort(error)
          return
        }
        sink.enqueue(notification)
      },
      onSettle: (reason, error) => {
        finish(reason === 'error' ? error : undefined)
      },
    },
    controller.signal,
  ).then(
    (value) => {
      finish()
      return value as Result
    },
    (error: unknown) => {
      // A failure before the exchange started never reaches `onSettle`.
      if (controller.signal.aborted) finish()
      else finish(error instanceof Error ? error : new Error(String(error)))
      throw error
    },
  )
  // Avoid an unhandled rejection when only `notifications` is read.
  result.catch(() => {})
  return { notifications, result }
}
