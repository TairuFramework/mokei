import {
  type ContextClient,
  type ContextTypes,
  listPaged,
  onListenNotification,
  openStream,
  type PagedResult,
  type RequestOptions,
  requireClientExtension,
} from '@mokei/context-client'
import type {
  EventType,
  ListEventsResult,
  PollEventsParams,
  PollEventsResult,
  StreamEventsParams,
} from '@mokei/context-protocol'
import {
  EVENTS,
  EVENTS_LIST_CHANGED_METHOD,
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  INTERNAL_ERROR,
  listEventsResultSchema,
  pollEventsResultSchema,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'

import {
  type EventStreamFrame,
  type RecordValidator,
  toEventStreamFrame,
  validator,
} from './frames.js'
import { type WatchItem, type WatchParams, watchEvents } from './watch.js'

/** The Events extension methods of a `ContextClient` built with `extensions: [EVENTS]`. */
export type EventsClient = {
  /** Fetches one page of the event types the server offers. */
  listEvents(
    params?: { cursor?: string },
    options?: RequestOptions,
  ): Promise<{ events: Array<EventType>; nextCursor?: string }>
  /** Fetches every page of the event types the server offers. */
  listAllEvents(options?: RequestOptions): Promise<Array<EventType>>
  /** One `events/poll` request. Rejects with `RPCError` if the result is not a poll result. */
  poll(params: PollEventsParams, options?: RequestOptions): Promise<PollEventsResult>
  /**
   * Opens one `events/stream` request and exposes its schema-checked frames; malformed
   * notifications are dropped. No reconnects. Buffers up to `maxBufferedNotifications` (default
   * 1000), then errors `frames` with `RESOURCE_EXHAUSTED`; use `watch` for slow readers.
   */
  stream(
    params: StreamEventsParams,
    options?: { signal?: AbortSignal; maxBufferedNotifications?: number },
  ): { frames: ReadableStream<EventStreamFrame>; result: Promise<unknown> }
  /** Watches an event type: streams or polls, reconnects from the last cursor, dedups event ids. */
  watch(params: WatchParams, options?: { signal?: AbortSignal }): ReadableStream<WatchItem>
  /** Calls `listener` on each `events/list_changed`; returns an unsubscribe function. */
  onListChanged(listener: () => void): () => void
}

const validateListResult = validator(listEventsResultSchema)
const validatePollResult = validator(pollEventsResultSchema)

function checkResult<R>(validate: RecordValidator, method: string, result: unknown): R {
  const checked = validate(result)
  if (checked.issues != null) {
    throw new RPCError({ code: INTERNAL_ERROR, message: `Invalid ${method} result` })
  }
  return checked.value as R
}

/**
 * Wraps `client` with the Events extension methods. The client must be built with
 * `extensions: [EVENTS]`. Event payloads are untrusted, never checked against `payloadSchema`.
 */
export function createEventsClient<T extends ContextTypes>(client: ContextClient<T>): EventsClient {
  const requestList = async (
    params: Record<string, unknown>,
    options?: RequestOptions,
  ): Promise<ListEventsResult> => {
    const result = await client.request(EVENTS_LIST_METHOD, params, options)
    return checkResult<ListEventsResult>(validateListResult, EVENTS_LIST_METHOD, result)
  }

  const events: EventsClient = {
    async listEvents(params, options) {
      await requireClientExtension(client, EVENTS, EVENTS_LIST_METHOD, options)
      return await requestList(params ?? {}, options)
    },

    async listAllEvents(options = {}) {
      await requireClientExtension(client, EVENTS, EVENTS_LIST_METHOD, options)
      const result = await listPaged(
        client,
        EVENTS_LIST_METHOD,
        'events',
        (pageParams, pageOptions) => {
          return requestList(pageParams, pageOptions) as Promise<PagedResult>
        },
        { ...options },
      )
      return (result as ListEventsResult).events
    },

    async poll(params, options) {
      await requireClientExtension(client, EVENTS, EVENTS_POLL_METHOD, options)
      const result = await client.request(EVENTS_POLL_METHOD, params, options)
      return checkResult<PollEventsResult>(validatePollResult, EVENTS_POLL_METHOD, result)
    },

    stream(params, options) {
      const { notifications, result } = openStream(
        client,
        EVENTS_STREAM_METHOD,
        params as Record<string, unknown>,
        options,
      )
      const reader = notifications.getReader()
      const frames = new ReadableStream<EventStreamFrame>({
        pull: async (controller) => {
          for (;;) {
            const next = await reader.read()
            if (next.done) {
              controller.close()
              return
            }
            const frame = toEventStreamFrame(next.value)
            if (frame != null) {
              controller.enqueue(frame)
              return
            }
          }
        },
        cancel: (reason) => reader.cancel(reason),
      })
      return { frames, result }
    },

    watch(params, options) {
      return watchEvents(client, events, params, options)
    },

    onListChanged(listener) {
      // Always enabled: the server drops the key itself if it serves no list changes. Reading
      // declared settings here would drop the key on the listen reopened after a discovery reset.
      return onListenNotification(client, {
        filterKey: 'eventsListChanged',
        method: EVENTS_LIST_CHANGED_METHOD,
        enabled: () => true,
        listener: () => listener(),
      })
    },
  }
  return events
}
