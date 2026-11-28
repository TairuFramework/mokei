import type { ServerNotification } from '@mokei/context-protocol'

import { type ContextClient, streamExchangeAccess } from './client.js'
import type { ContextTypes, UnknownContextTypes } from './types.js'

/** @internal */
export type OpenStreamOptions = { signal?: AbortSignal }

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
 *
 * @internal
 */
export function openStream<Result = unknown, T extends ContextTypes = UnknownContextTypes>(
  client: ContextClient<T>,
  method: string,
  params: Record<string, unknown>,
  options?: OpenStreamOptions,
): OpenedStream<Result> {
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

  const notifications = new ReadableStream<ServerNotification>({
    start: (streamController) => {
      sink = streamController
    },
    cancel: (reason) => {
      finished = true
      signal?.removeEventListener('abort', onAbort)
      controller.abort(reason ?? new Error('Stream cancelled'))
    },
  })

  const result = streamExchangeAccess(
    client,
    method,
    params,
    {
      onNotification: (notification) => {
        if (!finished) sink?.enqueue(notification)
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
