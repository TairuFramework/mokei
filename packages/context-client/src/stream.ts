import { EVENTS_ERROR, type ServerNotification } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'

import { type ContextClient, streamExchangeAccess } from './client.js'
import type { ContextTypes, UnknownContextTypes } from './types.js'

/** Default bound on the notifications an `openStream` consumer has not read yet. */
const DEFAULT_MAX_BUFFERED_NOTIFICATIONS = 1000

/** @internal */
export type OpenStreamOptions = {
  signal?: AbortSignal
  /**
   * Most notifications held unread before the stream fails (default
   * {@link DEFAULT_MAX_BUFFERED_NOTIFICATIONS}). Past it the request is cancelled and
   * `notifications` errors with an `RPCError` of code -32025 (resource exhausted). Must be a
   * positive integer: `openStream` throws a `TypeError` otherwise.
   */
  maxBufferedNotifications?: number
}

/** @internal */
export type OpenedStream<Result> = {
  /** The request's notifications, in order. Cancelling it cancels the request. */
  notifications: ReadableStream<ServerNotification>
  /** The terminal result; rejects on an error response, a cancel, or a close with no terminal. */
  result: Promise<Result>
}

/**
 * Sends a held streaming extension request (one the server answers through `request.stream()`)
 * and exposes its notifications as a Web `ReadableStream`.
 *
 * - Gated like the extension's other methods (`requireClientExtension`); no request timeout.
 * - Notifications are routed by their `_meta` subscription id, the same correlator listen uses.
 * - Cancelling `notifications` or aborting `signal` cancels the request
 *   (`notifications/cancelled`, or the HTTP request's abort). `notifications` then closes.
 * - An error response errors `notifications` and rejects `result` with the `RPCError`.
 * - A close with no terminal result closes `notifications`; `result` rejects.
 * - Unread notifications are bounded by `maxBufferedNotifications`: a consumer that falls that
 *   far behind cancels the request and `notifications` errors with -32025. A value that is not a
 *   positive integer throws a `TypeError` before anything is sent.
 * - An abort before the client finished its setup ends the stream at once, sending nothing.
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
    // A zero high-water mark makes `desiredSize` the negated count of unread notifications.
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
      // A failure before the exchange started (the gate, or an abort) never reaches `onSettle`.
      // An abort closes `notifications`, as it does once the exchange is open.
      if (controller.signal.aborted) finish()
      else finish(error instanceof Error ? error : new Error(String(error)))
      throw error
    },
  )
  // A consumer reading only `notifications` must not surface an unhandled rejection.
  result.catch(() => {})
  return { notifications, result }
}
