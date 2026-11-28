import type { FromSchema, Schema } from '@sozai/schema'

import {
  metadata,
  notification,
  paginatedRequest,
  paginatedResult,
  request,
  requestId,
  result,
} from './rpc.js'
import { META_SUBSCRIPTION_ID } from './subscriptions.js'

/** Extension identifier of the Events extension. */
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events'

/** Error codes of the Events extension. */
export const EVENTS_ERROR = {
  NOT_FOUND: -32023,
  FORBIDDEN: -32024,
  RESOURCE_EXHAUSTED: -32025,
  UNSUPPORTED: -32026,
  CALLBACK_ENDPOINT_ERROR: -32027,
} as const

export const EVENTS_ACTIVE_METHOD = 'notifications/events/active'
export const EVENTS_EVENT_METHOD = 'notifications/events/event'
export const EVENTS_HEARTBEAT_METHOD = 'notifications/events/heartbeat'
export const EVENTS_ERROR_METHOD = 'notifications/events/error'
export const EVENTS_TERMINATED_METHOD = 'notifications/events/terminated'
export const EVENTS_LIST_CHANGED_METHOD = 'notifications/events/list_changed'

const nullableCursor = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
} as const satisfies Schema

const eventArguments = {
  additionalProperties: {},
  description: 'Arguments matching the event type `inputSchema`.',
  type: 'object',
} as const satisfies Schema

export const eventDeliverySchema = {
  description: 'Delivery mechanism an event type supports.',
  enum: ['poll', 'push', 'webhook'],
  type: 'string',
} as const satisfies Schema
export type EventDelivery = FromSchema<typeof eventDeliverySchema>

export const eventTypeSchema = {
  description: 'Description of an event type a server offers.',
  properties: {
    _meta: metadata,
    name: { description: 'Unique event type name.', type: 'string' },
    description: { type: 'string' },
    delivery: { items: eventDeliverySchema, minItems: 1, type: 'array' },
    inputSchema: {
      additionalProperties: {},
      description: 'JSON Schema of the arguments a subscription takes.',
      type: 'object',
    },
    payloadSchema: {
      additionalProperties: {},
      description: 'JSON Schema of the `data` of an occurrence.',
      type: 'object',
    },
  },
  required: ['name', 'description', 'delivery', 'inputSchema', 'payloadSchema'],
  type: 'object',
} as const satisfies Schema
export type EventType = FromSchema<typeof eventTypeSchema>

export const eventOccurrenceSchema = {
  description: 'A single occurrence of an event.',
  properties: {
    _meta: metadata,
    eventId: { type: 'string' },
    name: { type: 'string' },
    timestamp: { description: 'ISO 8601 timestamp.', type: 'string' },
    data: { additionalProperties: {}, type: 'object' },
  },
  required: ['eventId', 'name', 'timestamp', 'data'],
  type: 'object',
} as const satisfies Schema
export type EventOccurrence = FromSchema<typeof eventOccurrenceSchema>

export const listEventsParamsSchema = {
  description: 'Params of an events/list request.',
  properties: { cursor: { type: 'string' }, _meta: metadata },
  additionalProperties: {},
  type: 'object',
} as const satisfies Schema
export type ListEventsParams = FromSchema<typeof listEventsParamsSchema>

export const listEventsResultSchema = {
  description: 'Result of an events/list request.',
  allOf: [
    paginatedResult,
    {
      properties: { events: { items: eventTypeSchema, type: 'array' } },
      required: ['events'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type ListEventsResult = FromSchema<typeof listEventsResultSchema>

export const pollEventsParamsSchema = {
  description: 'Params of an events/poll request.',
  properties: {
    _meta: metadata,
    name: { type: 'string' },
    arguments: eventArguments,
    cursor: nullableCursor,
    maxAgeMs: { type: 'number' },
    maxEvents: { type: 'number' },
  },
  required: ['name', 'arguments', 'cursor'],
  type: 'object',
} as const satisfies Schema
export type PollEventsParams = FromSchema<typeof pollEventsParamsSchema>

export const pollEventsResultSchema = {
  description: 'Result of an events/poll request.',
  allOf: [
    result,
    {
      properties: {
        events: { items: eventOccurrenceSchema, type: 'array' },
        cursor: nullableCursor,
        truncated: { type: 'boolean' },
        hasMore: { type: 'boolean' },
        nextPollMs: { type: 'number' },
      },
      required: ['events', 'cursor', 'truncated', 'hasMore', 'nextPollMs'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type PollEventsResult = FromSchema<typeof pollEventsResultSchema>

export const streamEventsParamsSchema = {
  description: 'Params of an events/stream request.',
  properties: {
    _meta: metadata,
    name: { type: 'string' },
    arguments: eventArguments,
    cursor: nullableCursor,
    maxAgeMs: { type: 'number' },
    heartbeatMs: { type: 'number' },
  },
  required: ['name', 'arguments', 'cursor'],
  type: 'object',
} as const satisfies Schema
export type StreamEventsParams = FromSchema<typeof streamEventsParamsSchema>

/**
 * Not a member of the revision's `serverResult` union, by design: the terminal is
 * `{ resultType: 'complete' }` with no other field, which the union's closed `emptyResult` already
 * admits, and `events/stream` is uncached, so it never carries cache hints that would need a
 * dedicated member. Exported for consumers that check a terminal on its own.
 */
export const streamEventsResultSchema = {
  description: 'Terminal result of an events/stream request.',
  allOf: [
    result,
    {
      properties: { resultType: { const: 'complete', type: 'string' } },
      type: 'object',
    },
  ],
} as const satisfies Schema
export type StreamEventsResult = FromSchema<typeof streamEventsResultSchema>

export const eventsActiveSchema = {
  description: 'Params of notifications/events/active.',
  properties: {
    _meta: metadata,
    cursor: nullableCursor,
    truncated: { type: 'boolean' },
    heartbeatMs: { type: 'number' },
  },
  required: ['cursor', 'truncated', 'heartbeatMs'],
  type: 'object',
} as const satisfies Schema
export type EventsActive = FromSchema<typeof eventsActiveSchema>

export const eventsEventSchema = {
  description: 'Params of notifications/events/event: an occurrence plus the resume cursor.',
  allOf: [
    eventOccurrenceSchema,
    {
      properties: { cursor: nullableCursor },
      required: ['cursor'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type EventsEvent = FromSchema<typeof eventsEventSchema>

export const eventsHeartbeatSchema = {
  description: 'Params of notifications/events/heartbeat.',
  properties: { _meta: metadata, cursor: nullableCursor },
  required: ['cursor'],
  type: 'object',
} as const satisfies Schema
export type EventsHeartbeat = FromSchema<typeof eventsHeartbeatSchema>

const eventsErrorObject = {
  properties: {
    code: { type: 'integer' },
    message: { type: 'string' },
    data: {},
  },
  required: ['code', 'message'],
  type: 'object',
} as const satisfies Schema

export const eventsErrorSchema = {
  description: 'Params of notifications/events/error. Recoverable: the stream stays open.',
  properties: { _meta: metadata, error: eventsErrorObject },
  required: ['error'],
  type: 'object',
} as const satisfies Schema
export type EventsError = FromSchema<typeof eventsErrorSchema>

export const eventsTerminatedSchema = {
  description: 'Params of notifications/events/terminated. Ends the stream.',
  properties: { _meta: metadata, error: eventsErrorObject },
  required: ['error'],
  type: 'object',
} as const satisfies Schema
export type EventsTerminated = FromSchema<typeof eventsTerminatedSchema>

export const EVENTS_LIST_METHOD = 'events/list'
export const EVENTS_POLL_METHOD = 'events/poll'
export const EVENTS_STREAM_METHOD = 'events/stream'

export const listEventsRequest = {
  description: 'Sent from the client to request the event types the server offers.',
  allOf: [
    paginatedRequest,
    {
      properties: {
        method: { const: EVENTS_LIST_METHOD, type: 'string' },
        params: listEventsParamsSchema,
      },
      required: ['method'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type ListEventsRequest = FromSchema<typeof listEventsRequest>

export const pollEventsRequest = {
  description: 'Sent from the client to poll for occurrences of an event type.',
  allOf: [
    request,
    {
      properties: {
        method: { const: EVENTS_POLL_METHOD, type: 'string' },
        params: pollEventsParamsSchema,
      },
      required: ['method', 'params'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type PollEventsRequest = FromSchema<typeof pollEventsRequest>

export const streamEventsRequest = {
  description: 'Sent from the client to stream occurrences of an event type.',
  allOf: [
    request,
    {
      properties: {
        method: { const: EVENTS_STREAM_METHOD, type: 'string' },
        params: streamEventsParamsSchema,
      },
      required: ['method', 'params'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type StreamEventsRequest = FromSchema<typeof streamEventsRequest>

/** `params._meta` of a frame on an `events/stream` exchange: it names the exchange it rides on. */
const streamFrameMeta = {
  properties: {
    _meta: {
      properties: { [META_SUBSCRIPTION_ID]: requestId },
      required: [META_SUBSCRIPTION_ID],
      type: 'object',
    },
  },
  required: ['_meta'],
  type: 'object',
} as const satisfies Schema

/**
 * A notification sent on an `events/stream` exchange. Its `params._meta` must carry the
 * `subscriptionId` naming that exchange: without it the frame cannot be routed to its stream.
 */
function streamFrameNotification<M extends string, P extends Schema>(method: M, params: P) {
  return {
    allOf: [
      notification,
      {
        properties: {
          method: { const: method, type: 'string' },
          params: { allOf: [params, streamFrameMeta] },
        },
        required: ['method', 'params'],
        type: 'object',
      },
    ],
  } as const satisfies Schema
}

export const eventsActiveNotification = streamFrameNotification(
  EVENTS_ACTIVE_METHOD,
  eventsActiveSchema,
)
export type EventsActiveNotification = FromSchema<typeof eventsActiveNotification>

export const eventsEventNotification = streamFrameNotification(
  EVENTS_EVENT_METHOD,
  eventsEventSchema,
)
export type EventsEventNotification = FromSchema<typeof eventsEventNotification>

export const eventsHeartbeatNotification = streamFrameNotification(
  EVENTS_HEARTBEAT_METHOD,
  eventsHeartbeatSchema,
)
export type EventsHeartbeatNotification = FromSchema<typeof eventsHeartbeatNotification>

export const eventsErrorNotification = streamFrameNotification(
  EVENTS_ERROR_METHOD,
  eventsErrorSchema,
)
export type EventsErrorNotification = FromSchema<typeof eventsErrorNotification>

export const eventsTerminatedNotification = streamFrameNotification(
  EVENTS_TERMINATED_METHOD,
  eventsTerminatedSchema,
)
export type EventsTerminatedNotification = FromSchema<typeof eventsTerminatedNotification>

/** Sent over `subscriptions/listen`; `params` is optional, as for the core `list_changed`. */
export const eventsListChangedNotification = {
  allOf: [
    notification,
    {
      properties: {
        method: { const: EVENTS_LIST_CHANGED_METHOD, type: 'string' },
        params: { properties: { _meta: metadata }, type: 'object' },
      },
      required: ['method'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type EventsListChangedNotification = FromSchema<typeof eventsListChangedNotification>
