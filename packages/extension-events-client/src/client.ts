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

export type EventsClient = {
  listEvents(
    params?: { cursor?: string },
    options?: RequestOptions,
  ): Promise<{ events: Array<EventType>; nextCursor?: string }>
  listAllEvents(options?: RequestOptions): Promise<Array<EventType>>
  poll(params: PollEventsParams, options?: RequestOptions): Promise<PollEventsResult>
  stream(
    params: StreamEventsParams,
    options?: { signal?: AbortSignal; maxBufferedNotifications?: number },
  ): { frames: ReadableStream<EventStreamFrame>; result: Promise<unknown> }
  watch(params: WatchParams, options?: { signal?: AbortSignal }): ReadableStream<WatchItem>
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
      await requireClientExtension({
        client,
        definition: EVENTS,
        method: EVENTS_LIST_METHOD,
        ...options,
      })
      return await requestList(params ?? {}, options)
    },

    async listAllEvents(options = {}) {
      await requireClientExtension({
        client,
        definition: EVENTS,
        method: EVENTS_LIST_METHOD,
        ...options,
      })
      const result = await listPaged({
        client,
        method: EVENTS_LIST_METHOD,
        key: 'events',
        send: (pageParams, pageOptions) => {
          return requestList(pageParams, pageOptions) as Promise<PagedResult>
        },
        listParams: { ...options },
      })
      return (result as ListEventsResult).events
    },

    async poll(params, options) {
      await requireClientExtension({
        client,
        definition: EVENTS,
        method: EVENTS_POLL_METHOD,
        ...options,
      })
      const result = await client.request(EVENTS_POLL_METHOD, params, options)
      return checkResult<PollEventsResult>(validatePollResult, EVENTS_POLL_METHOD, result)
    },

    stream(params, options) {
      const { notifications, result } = openStream({
        client,
        method: EVENTS_STREAM_METHOD,
        params: params as Record<string, unknown>,
        ...options,
      })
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
      return watchEvents({ client, events, params, signal: options?.signal })
    },

    onListChanged(listener) {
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
