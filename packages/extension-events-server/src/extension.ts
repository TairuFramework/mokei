import {
  EVENTS,
  EVENTS_ACTIVE_METHOD,
  EVENTS_ERROR,
  EVENTS_ERROR_METHOD,
  EVENTS_EVENT_METHOD,
  EVENTS_HEARTBEAT_METHOD,
  EVENTS_LIST_CHANGED_METHOD,
  EVENTS_TERMINATED_METHOD,
  type EventsActive,
  type EventsError,
  type EventsEvent,
  type EventsHeartbeat,
  type EventsTerminated,
  INTERNAL_ERROR,
  type Notification,
  type PollEventsParams,
  type PollEventsResult,
  type ServerNotification,
  type StreamEventsParams,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import type {
  ExtensionHandlerRequest,
  ExtensionMethodHandler,
  ServerExtension,
} from '@mokei/context-server'

import type { EventCatalog, EventTypeDefinition, EventTypeDelivery } from './catalog.js'
import type { StoredEvent } from './store.js'

export type HeartbeatOptions = { default: number; min: number; max: number }

export type EventsServerExtensionOptions = {
  /**
   * Heartbeat interval granted to streams, in milliseconds. Default 30s, clamped to 5s-300s. Each
   * bound must be a finite number above 0 with `min <= max`, or `eventsServerExtension` throws a
   * `TypeError`.
   */
  heartbeatMs?: HeartbeatOptions
  /** `nextPollMs` returned by `events/poll`. Default 5000. */
  nextPollMs?: number
  /** Maximum events returned by one `events/poll`. Default 100. */
  maxEventsPerPoll?: number
}

export const DEFAULT_HEARTBEAT_MS: HeartbeatOptions = { default: 30_000, min: 5_000, max: 300_000 }
export const DEFAULT_NEXT_POLL_MS = 5_000
export const DEFAULT_MAX_EVENTS_PER_POLL = 100

const DEFAULT_DELIVERY: ReadonlyArray<EventTypeDelivery> = ['poll', 'push']

type ErrorObject = { code: number; message: string; data?: unknown }

function toErrorObject(error: unknown): ErrorObject {
  if (error instanceof RPCError) {
    return error.data === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, data: error.data }
  }
  return { code: INTERNAL_ERROR, message: error instanceof Error ? error.message : String(error) }
}

/** The params of each Events notification this extension writes, by method. */
type EventsNotificationParams = {
  [EVENTS_ACTIVE_METHOD]: EventsActive
  [EVENTS_EVENT_METHOD]: EventsEvent
  [EVENTS_HEARTBEAT_METHOD]: EventsHeartbeat
  [EVENTS_ERROR_METHOD]: EventsError
  [EVENTS_TERMINATED_METHOD]: EventsTerminated
  [EVENTS_LIST_CHANGED_METHOD]: Record<string, never>
}

type EventsMethod = keyof EventsNotificationParams

/**
 * An Events notification typed by its method's params, as a generic JSON-RPC `Notification`, cast
 * once to `ServerNotification`: the core aggregate carries no Events members (extensions own their
 * wire), so the writable and the hub take it as an opaque server notification.
 */
function toNotification<Method extends EventsMethod>(
  method: Method,
  params: EventsNotificationParams[Method],
): ServerNotification {
  const notification: Notification = { jsonrpc: '2.0', method, params }
  return notification as ServerNotification
}

/** Throws a `TypeError` unless every bound is a finite positive number and `min <= max`. */
function validateHeartbeat(heartbeat: HeartbeatOptions): HeartbeatOptions {
  for (const key of ['default', 'min', 'max'] as const) {
    const value = heartbeat[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new TypeError(
        `heartbeatMs.${key} must be a finite number of milliseconds above 0, got ${String(value)}`,
      )
    }
  }
  if (heartbeat.min > heartbeat.max) {
    throw new TypeError(
      `heartbeatMs.min (${heartbeat.min}) must not exceed heartbeatMs.max (${heartbeat.max})`,
    )
  }
  return heartbeat
}

function notBeforeOf(maxAgeMs: number | undefined): string | undefined {
  return maxAgeMs == null ? undefined : new Date(Date.now() - maxAgeMs).toISOString()
}

/** Resolves a subscription: known name, delivery supported, valid arguments, authorized. */
async function resolveSubscription(
  catalog: EventCatalog,
  request: ExtensionHandlerRequest,
  delivery: EventTypeDelivery,
): Promise<{ definition: EventTypeDefinition; args: Record<string, unknown> }> {
  const params = request.params as { name: string; arguments?: Record<string, unknown> }
  const { name } = params
  const definition = catalog.get(name)
  if (definition == null) {
    throw new RPCError({ code: EVENTS_ERROR.NOT_FOUND, message: `Unknown event type ${name}` })
  }
  if (!(definition.delivery ?? DEFAULT_DELIVERY).includes(delivery)) {
    throw new RPCError({
      code: EVENTS_ERROR.UNSUPPORTED,
      message: `Event type ${name} does not support ${delivery} delivery`,
    })
  }
  const args = catalog.validateArguments(name, params.arguments ?? {})
  await definition.authorize?.(args, request.auth)
  // The type may have been removed while authorizing: the store is touched only for known names.
  const current = catalog.get(name)
  if (current == null) {
    throw new RPCError({ code: EVENTS_ERROR.NOT_FOUND, message: `Unknown event type ${name}` })
  }
  return { definition: current, args }
}

/**
 * Serves the Events extension (`2026-07-28` only) from `catalog` on a `ContextServer`, through
 * its `extensions` option: `events/list`, `events/poll` and `events/stream`, with list changes
 * fanned out to `subscriptions/listen` streams opted in with `eventsListChanged`.
 */
export function eventsServerExtension(
  catalog: EventCatalog,
  options: EventsServerExtensionOptions = {},
): ServerExtension {
  const heartbeat = validateHeartbeat(options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS)
  const nextPollMs = options.nextPollMs ?? DEFAULT_NEXT_POLL_MS
  const maxEventsPerPoll = options.maxEventsPerPoll ?? DEFAULT_MAX_EVENTS_PER_POLL
  const { store } = catalog

  const grantHeartbeat = (requested: number | undefined): number => {
    return Math.min(heartbeat.max, Math.max(heartbeat.min, requested ?? heartbeat.default))
  }

  /** Whether an occurrence matches the subscriber's arguments; throws what `matches` throws. */
  const matches = (
    definition: EventTypeDefinition,
    args: Record<string, unknown>,
    event: StoredEvent,
  ): boolean => definition.matches?.(args, event.data as Record<string, unknown>) ?? true

  const poll: ExtensionMethodHandler = async (request): Promise<PollEventsResult> => {
    const { definition, args } = await resolveSubscription(catalog, request, 'poll')
    const params = request.params as PollEventsParams
    if (params.cursor == null) {
      const cursor = await store.head(params.name)
      return { events: [], cursor, truncated: false, hasMore: false, nextPollMs }
    }
    const limit = Math.max(0, Math.min(params.maxEvents ?? maxEventsPerPoll, maxEventsPerPoll))
    const read = await store.read({
      name: params.name,
      after: params.cursor,
      notBefore: notBeforeOf(params.maxAgeMs),
      limit,
    })
    const events = read.events
      .filter((event) => {
        try {
          return matches(definition, args, event)
        } catch {
          // A failing `matches` skips the occurrence: the cursor still moves past it.
          return false
        }
      })
      .map(({ cursor: _, ...occurrence }) => occurrence)
    return {
      events,
      cursor: read.cursor,
      truncated: read.truncated,
      hasMore: read.hasMore,
      nextPollMs,
    }
  }

  const stream: ExtensionMethodHandler = async (request) => {
    const { definition, args } = await resolveSubscription(catalog, request, 'push')
    const params = request.params as StreamEventsParams
    const { name } = params
    const notBefore = notBeforeOf(params.maxAgeMs)
    let after: string | null
    let active: EventsActive
    const heartbeatMs = grantHeartbeat(params.heartbeatMs)
    if (params.cursor == null) {
      // "From now": the tail starts after the head.
      after = await store.head(name)
      active = { cursor: after, truncated: false, heartbeatMs }
    } else {
      after = params.cursor
      const read = await store.read({ name, after, notBefore, limit: 0 })
      active = { cursor: read.cursor, truncated: read.truncated, heartbeatMs }
    }
    if (catalog.get(name) == null) {
      throw new RPCError({ code: EVENTS_ERROR.NOT_FOUND, message: `Unknown event type ${name}` })
    }

    const opened = request.stream({ result: { resultType: 'complete' } })
    const writer = opened.writable.getWriter()
    const controller = new AbortController()
    const reader = store.tail({ name, after, notBefore, signal: controller.signal }).getReader()
    let latest = active.cursor
    let ended = false
    let timer: ReturnType<typeof setInterval> | undefined

    /** Writes one frame after `writer.ready`; false once the stream ended or the write failed. */
    const send = async <Method extends EventsMethod>(
      method: Method,
      frame: EventsNotificationParams[Method],
    ): Promise<boolean> => {
      try {
        await writer.ready
        if (ended) return false
        await writer.write(toNotification(method, frame))
        return true
      } catch {
        end()
        return false
      }
    }

    /** Releases the tail, the heartbeat and the removal listener. Idempotent. */
    const end = (): boolean => {
      if (ended) return false
      ended = true
      clearInterval(timer)
      offRemoved()
      request.signal.removeEventListener('abort', onAbort)
      controller.abort()
      void reader.cancel().catch(() => {})
      return true
    }

    /** Ends the stream with `notifications/events/terminated`, then the terminal result. */
    const terminate = async (error: ErrorObject): Promise<void> => {
      if (!end()) return
      try {
        await writer.ready
        await writer.write(toNotification(EVENTS_TERMINATED_METHOD, { error }))
        await writer.close()
      } catch {
        // The stream already ended: cancelled or disposed.
      }
    }

    const offRemoved = catalog.onRemoved((removed) => {
      if (removed === name) {
        void terminate({ code: EVENTS_ERROR.NOT_FOUND, message: `Event type ${name} was removed` })
      }
    })
    // A client cancel aborts the signal; a server dispose errors the writable.
    const onAbort = (): void => {
      end()
    }
    request.signal.addEventListener('abort', onAbort, { once: true })
    writer.closed.then(onAbort, onAbort)

    const pump = async (): Promise<void> => {
      if (!(await send(EVENTS_ACTIVE_METHOD, active))) return
      // A tick is skipped while the previous heartbeat is undelivered: a stalled consumer never
      // accumulates stale heartbeats.
      let beating = false
      timer = setInterval(() => {
        if (beating) return
        beating = true
        void send(EVENTS_HEARTBEAT_METHOD, { cursor: latest }).finally(() => {
          beating = false
        })
      }, heartbeatMs)
      while (!ended) {
        let next: ReadableStreamReadResult<StoredEvent>
        try {
          next = await reader.read()
        } catch (error) {
          // A tail error, e.g. RESOURCE_EXHAUSTED once the consumer fell behind retention.
          await terminate(toErrorObject(error))
          return
        }
        if (ended) return
        if (next.done) {
          // A store's tail never ends on its own; ending here would leave heartbeats running.
          await terminate({ code: INTERNAL_ERROR, message: 'Event store tail ended' })
          return
        }
        const event = next.value
        latest = event.cursor
        let matched: boolean
        try {
          matched = matches(definition, args, event)
        } catch (error) {
          if (!(await send(EVENTS_ERROR_METHOD, { error: toErrorObject(error) }))) return
          continue
        }
        if (matched && !(await send(EVENTS_EVENT_METHOD, event))) return
      }
    }
    if (request.signal.aborted) {
      end()
    } else {
      void pump()
    }
    return opened.response
  }

  return {
    definition: EVENTS,
    settings: { listChanged: true },
    handlers: {
      // Every event type on one page, like `tools/list`.
      'events/list': () => ({ events: [...catalog.list()] }),
      'events/poll': poll,
      'events/stream': stream,
    },
    uncached: ['events/poll', 'events/stream'],
    streaming: ['events/stream'],
    listen: { filterKeys: ['eventsListChanged'] },
    attachHub(hub) {
      return catalog.onListChanged(() => {
        void hub
          .notify('eventsListChanged', toNotification(EVENTS_LIST_CHANGED_METHOD, {}))
          .catch(() => {})
      })
    },
  }
}
