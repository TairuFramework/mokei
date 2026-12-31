import { EVENTS_ERROR, type ServerNotification } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { onAbort } from '@sozai/async'

import { type ContextClient, streamExchangeAccess } from './client.js'
import type { ContextTypes, UnknownContextTypes } from './types.js'

const DEFAULT_MAX_BUFFERED_NOTIFICATIONS = 1000

/** @internal */
export type OpenStreamOptions = {
  signal?: AbortSignal
  maxBufferedNotifications?: number
}

/** @internal */
export type OpenedStream<Result> = {
  notifications: ReadableStream<ServerNotification>
  result: Promise<Result>
}

export type OpenStreamParams<T extends ContextTypes = UnknownContextTypes> = {
  client: ContextClient<T>
  method: string
  params: Record<string, unknown>
} & OpenStreamOptions

/** @internal */
export function openStream<Result = unknown, T extends ContextTypes = UnknownContextTypes>({
  client,
  method,
  params,
  signal,
  maxBufferedNotifications,
}: OpenStreamParams<T>): OpenedStream<Result> {
  const maxBuffered = maxBufferedNotifications ?? DEFAULT_MAX_BUFFERED_NOTIFICATIONS
  if (!Number.isInteger(maxBuffered) || maxBuffered < 1) {
    throw new TypeError(
      `maxBufferedNotifications must be a positive integer, got ${String(maxBuffered)}`,
    )
  }
  const controller = new AbortController()
  const offAbort = onAbort(signal, () => controller.abort(signal?.reason))

  let sink: ReadableStreamDefaultController<ServerNotification> | undefined
  let finished = false
  const finish = (error?: Error) => {
    if (finished) return
    finished = true
    offAbort()
    try {
      if (error == null) sink?.close()
      else sink?.error(error)
    } catch {}
  }

  const notifications = new ReadableStream<ServerNotification>(
    {
      start: (streamController) => {
        sink = streamController
      },
      cancel: (reason) => {
        finished = true
        offAbort()
        controller.abort(reason ?? new Error('Stream cancelled'))
      },
    },
    { highWaterMark: 0 },
  )

  const result = streamExchangeAccess({
    client,
    method,
    params,
    handlers: {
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
    signal: controller.signal,
  }).then(
    (value) => {
      finish()
      return value as Result
    },
    (error: unknown) => {
      if (controller.signal.aborted) finish()
      else finish(error instanceof Error ? error : new Error(String(error)))
      throw error
    },
  )
  result.catch(() => {})
  return { notifications, result }
}
