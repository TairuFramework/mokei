import { createValidator } from '@sozai/schema'
import { describe, expect, test } from 'vitest'

import {
  EVENTS_ACTIVE_METHOD,
  EVENTS_ERROR,
  EVENTS_EXTENSION,
  EVENTS_LIST_CHANGED_METHOD,
  eventDeliverySchema,
  eventOccurrenceSchema,
  eventsActiveSchema,
  eventsErrorSchema,
  eventsEventSchema,
  eventsHeartbeatSchema,
  eventsTerminatedSchema,
  eventTypeSchema,
  listEventsParamsSchema,
  listEventsResultSchema,
  pollEventsParamsSchema,
  pollEventsResultSchema,
  streamEventsParamsSchema,
  streamEventsResultSchema,
} from '../src/events.js'
import { EVENTS, extensionForClientMethod, MCP_NAME_HEADER_SOURCE } from '../src/index.js'
import { subscriptionFilter } from '../src/subscriptions.js'

function ok(schema: Parameters<typeof createValidator>[0], value: unknown) {
  expect(createValidator(schema)(value).issues).toBeUndefined()
}
function bad(schema: Parameters<typeof createValidator>[0], value: unknown) {
  expect(createValidator(schema)(value).issues).toBeDefined()
}

const EVENT_TYPE = {
  name: 'build.finished',
  description: 'A build finished',
  delivery: ['poll', 'push'],
  inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
  payloadSchema: { type: 'object' },
}
const OCCURRENCE = {
  eventId: 'evt-1',
  name: 'build.finished',
  timestamp: '2026-11-28T10:00:00Z',
  data: { repo: 'mokei' },
}

describe('events registry', () => {
  test('constants', () => {
    expect(EVENTS_EXTENSION).toBe('io.modelcontextprotocol/events')
    expect(EVENTS_ERROR).toEqual({
      NOT_FOUND: -32023,
      FORBIDDEN: -32024,
      RESOURCE_EXHAUSTED: -32025,
      UNSUPPORTED: -32026,
      CALLBACK_ENDPOINT_ERROR: -32027,
    })
    expect(EVENTS_ACTIVE_METHOD).toBe('notifications/events/active')
    expect(EVENTS_LIST_CHANGED_METHOD).toBe('notifications/events/list_changed')
  })

  test('found by method on 2026-07-28 only', () => {
    for (const method of ['events/list', 'events/poll', 'events/stream']) {
      expect(extensionForClientMethod(method)).toBe(EVENTS)
    }
    expect(EVENTS.protocolVersions.has('2026-07-28')).toBe(true)
    expect(EVENTS.protocolVersions.has('2025-11-25')).toBe(false)
    expect(EVENTS.clientDeclaration).toBe('none')
    expect(EVENTS.listenFilterKeys).toEqual(new Set(['eventsListChanged']))
    expect(EVENTS.serverMethods.size).toBe(0)
  })

  test('Mcp-Name header source', () => {
    expect(MCP_NAME_HEADER_SOURCE.get('events/poll')).toBe('name')
    expect(MCP_NAME_HEADER_SOURCE.get('events/stream')).toBe('name')
  })
})

describe('events schemas', () => {
  test('event type and delivery', () => {
    ok(eventDeliverySchema, 'webhook')
    bad(eventDeliverySchema, 'carrier-pigeon')
    ok(eventTypeSchema, EVENT_TYPE)
    bad(eventTypeSchema, { ...EVENT_TYPE, delivery: [] })
  })

  test('occurrence', () => {
    ok(eventOccurrenceSchema, OCCURRENCE)
    ok(eventOccurrenceSchema, { ...OCCURRENCE, _meta: { a: 1 } })
    const { eventId: _eventId, ...missing } = OCCURRENCE
    bad(eventOccurrenceSchema, missing)
    bad(eventOccurrenceSchema, { ...OCCURRENCE, data: 'text' })
    bad(eventOccurrenceSchema, { ...OCCURRENCE, data: [] })
  })

  test('list', () => {
    ok(listEventsParamsSchema, {})
    ok(listEventsParamsSchema, { cursor: 'c' })
    ok(listEventsResultSchema, { events: [EVENT_TYPE], nextCursor: 'n' })
    bad(listEventsResultSchema, { events: [{ ...EVENT_TYPE, delivery: [] }] })
  })

  test('poll', () => {
    ok(pollEventsParamsSchema, { name: 'build.finished', arguments: {}, cursor: null })
    ok(pollEventsParamsSchema, {
      name: 'build.finished',
      arguments: {},
      cursor: 'c',
      maxAgeMs: 1000,
      maxEvents: 10,
    })
    bad(pollEventsParamsSchema, { name: 'build.finished', arguments: {} })
    const result = {
      events: [OCCURRENCE],
      cursor: 'c2',
      truncated: false,
      hasMore: false,
      nextPollMs: 5000,
    }
    ok(pollEventsResultSchema, result)
    ok(pollEventsResultSchema, { ...result, cursor: null })
    const { nextPollMs: _nextPollMs, ...missing } = result
    bad(pollEventsResultSchema, missing)
  })

  test('stream', () => {
    ok(streamEventsParamsSchema, {
      name: 'build.finished',
      arguments: {},
      cursor: null,
      maxAgeMs: 5,
      heartbeatMs: 30000,
    })
    ok(streamEventsResultSchema, { resultType: 'complete' })
  })

  test('notification params', () => {
    ok(eventsActiveSchema, { cursor: 'c', truncated: false, heartbeatMs: 30000 })
    ok(eventsActiveSchema, { cursor: null, truncated: true, heartbeatMs: 30000 })
    ok(eventsEventSchema, { ...OCCURRENCE, cursor: 'c' })
    bad(eventsEventSchema, OCCURRENCE)
    ok(eventsHeartbeatSchema, { cursor: 'c' })
    const error = { code: EVENTS_ERROR.NOT_FOUND, message: 'gone' }
    ok(eventsErrorSchema, { error })
    ok(eventsTerminatedSchema, { error })
    bad(eventsTerminatedSchema, {})
  })

  test('listen filter accepts eventsListChanged', () => {
    ok(subscriptionFilter, { eventsListChanged: true })
    bad(subscriptionFilter, { eventsListChanged: 'yes' })
  })
})
