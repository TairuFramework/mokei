import type {
  EventsActive,
  EventsError,
  EventsEvent,
  EventsHeartbeat,
  EventsTerminated,
  ServerNotification,
} from '@mokei/context-protocol'
import {
  EVENTS_ACTIVE_METHOD,
  EVENTS_ERROR_METHOD,
  EVENTS_EVENT_METHOD,
  EVENTS_HEARTBEAT_METHOD,
  EVENTS_TERMINATED_METHOD,
  eventsActiveSchema,
  eventsErrorSchema,
  eventsEventSchema,
  eventsHeartbeatSchema,
  eventsTerminatedSchema,
} from '@mokei/context-protocol'
import { createValidator, type Schema, type Validator } from '@sozai/schema'

/** A notification of an `events/stream` request, with params checked against its method. */
export type EventStreamFrame = {
  method: string
  params: EventsActive | EventsEvent | EventsHeartbeat | EventsError | EventsTerminated
}

/** {@link EventStreamFrame} discriminated by method, for narrowing inside this package. */
export type TypedEventStreamFrame =
  | { method: typeof EVENTS_ACTIVE_METHOD; params: EventsActive }
  | { method: typeof EVENTS_EVENT_METHOD; params: EventsEvent }
  | { method: typeof EVENTS_HEARTBEAT_METHOD; params: EventsHeartbeat }
  | { method: typeof EVENTS_ERROR_METHOD; params: EventsError }
  | { method: typeof EVENTS_TERMINATED_METHOD; params: EventsTerminated }

/** Validator of a protocol schema, typed to yield a record. */
export type RecordValidator = Validator<Record<string, unknown>>

/** Validator for a protocol schema, typed to yield a record. */
export function validator(schema: Schema): RecordValidator {
  return createValidator<Schema, Record<string, unknown>>(schema)
}

const FRAME_VALIDATORS: Record<string, RecordValidator> = {
  [EVENTS_ACTIVE_METHOD]: validator(eventsActiveSchema),
  [EVENTS_EVENT_METHOD]: validator(eventsEventSchema),
  [EVENTS_HEARTBEAT_METHOD]: validator(eventsHeartbeatSchema),
  [EVENTS_ERROR_METHOD]: validator(eventsErrorSchema),
  [EVENTS_TERMINATED_METHOD]: validator(eventsTerminatedSchema),
}

/**
 * Checks one notification routed to an `events/stream` request. Returns the typed frame, or
 * `null` for a notification that is not an Events stream frame or whose params are malformed.
 */
export function toEventStreamFrame(notification: ServerNotification): TypedEventStreamFrame | null {
  const { method, params } = notification as { method?: unknown; params?: unknown }
  if (typeof method !== 'string' || !Object.hasOwn(FRAME_VALIDATORS, method)) {
    return null
  }
  const checked = (FRAME_VALIDATORS[method] as RecordValidator)(params)
  if (checked.issues != null) {
    return null
  }
  return { method, params: checked.value } as TypedEventStreamFrame
}
