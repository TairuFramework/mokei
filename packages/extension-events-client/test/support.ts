import { DirectTransports } from '@enkaku/transport'
import { ContextClient } from '@mokei/context-client'
import type {
  ClientMessage,
  EventType,
  ServerMessage,
  ServerNotification,
} from '@mokei/context-protocol'
import {
  EVENTS,
  EVENTS_ACTIVE_METHOD,
  EVENTS_ERROR_METHOD,
  EVENTS_EVENT_METHOD,
  EVENTS_HEARTBEAT_METHOD,
  EVENTS_LIST_METHOD,
  EVENTS_POLL_METHOD,
  EVENTS_STREAM_METHOD,
  EVENTS_TERMINATED_METHOD,
} from '@mokei/context-protocol'
import {
  ContextServer,
  type ExtensionHandlerRequest,
  type ServerExtension,
} from '@mokei/context-server'
import {
  createEventCatalog,
  type EventsServerExtensionOptions,
  type EventTypeDefinition,
  eventsServerExtension,
} from '@mokei/extension-events-server'
import { vi } from 'vitest'

import { createEventsClient, type WatchItem } from '../src/index.js'

const cleanup: Array<() => Promise<void>> = []

/** Disposes everything the setups below created; call it from `afterEach`. */
export async function disposeAll(): Promise<void> {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
}

function connect(extension: ServerExtension, clientEvents = true) {
  const pair = new DirectTransports<ServerMessage, ClientMessage>()
  cleanup.push(() => pair.dispose())
  const sent: Array<ClientMessage> = []
  const write = pair.client.write.bind(pair.client)
  pair.client.write = ((message: ClientMessage) => {
    sent.push(message)
    return write(message)
  }) as typeof pair.client.write
  const server = new ContextServer({
    name: 'events-client-test',
    version: '1.0.0',
    protocolVersions: ['2026-07-28'],
    transport: pair.server,
    subscriptions: true,
    resources: { list: () => ({ resources: [] }), read: () => ({ contents: [] }) },
    extensions: [extension],
  })
  cleanup.push(() => server.dispose())
  const client = new ContextClient({
    protocolVersion: '2026-07-28',
    transport: pair.client,
    extensions: clientEvents ? [EVENTS] : [],
  })
  cleanup.push(() => client.dispose())
  const requests = (method: string) =>
    sent.filter((message) => (message as { method?: string }).method === method)
  return { client, server, pair, sent, requests, events: createEventsClient(client) }
}

export const ORDER: EventTypeDefinition = {
  name: 'order.created',
  description: 'An order was created.',
  inputSchema: { type: 'object' },
  payloadSchema: { type: 'object', properties: { orderId: { type: 'string' } } },
}

/** A real Events server (`@mokei/extension-events-server`) and a client wrapped around it. */
export function realSetup(
  config: { types?: Array<EventTypeDefinition>; options?: EventsServerExtensionOptions } = {},
) {
  const catalog = createEventCatalog({ types: config.types ?? [ORDER] })
  return { catalog, ...connect(eventsServerExtension(catalog, config.options)) }
}

export function eventType(
  name: string,
  delivery: EventType['delivery'] = ['poll', 'push'],
): EventType {
  return { name, description: name, delivery, inputSchema: { type: 'object' }, payloadSchema: {} }
}

/** One `events/stream` request received by the fake server, with its writer. */
export type FakeStream = {
  request: ExtensionHandlerRequest
  writer: WritableStreamDefaultWriter<ServerNotification>
  write(method: string, params: Record<string, unknown>): Promise<void>
}

type FakeConfig = {
  /** Build the client without `extensions: [EVENTS]`. */
  clientEvents?: boolean
  types?: Array<EventType>
  list?: (request: ExtensionHandlerRequest) => unknown
  poll?: (request: ExtensionHandlerRequest) => unknown
  /** Called for each `events/stream`; return a value to answer without streaming. */
  stream?: (request: ExtensionHandlerRequest) => unknown
}

/** A server whose Events handlers are scripted by the test, for hostile and timing cases. */
export function fakeSetup(config: FakeConfig = {}) {
  const types = config.types ?? [eventType('ticks')]
  const streams: Array<FakeStream> = []
  const waiters: Array<() => void> = []
  const extension: ServerExtension = {
    definition: EVENTS,
    settings: { listChanged: true },
    handlers: {
      [EVENTS_LIST_METHOD]: (request) => config.list?.(request) ?? { events: types },
      [EVENTS_POLL_METHOD]: (request) => config.poll?.(request),
      [EVENTS_STREAM_METHOD]: (request) => {
        const answer = config.stream?.(request)
        if (answer !== undefined) return answer
        const stream = request.stream({ result: { resultType: 'complete' } })
        const writer = stream.writable.getWriter()
        streams.push({
          request,
          writer,
          write: (method, params) =>
            writer.write({ jsonrpc: '2.0', method, params } as unknown as ServerNotification),
        })
        for (const resolve of waiters.splice(0)) resolve()
        return stream.response
      },
    },
    streaming: [EVENTS_STREAM_METHOD],
    uncached: [EVENTS_POLL_METHOD, EVENTS_STREAM_METHOD],
  }
  const connected = connect(extension, config.clientEvents ?? true)
  /** Resolves with the `index`th stream request (0-based) once it has arrived. */
  const stream = async (index: number): Promise<FakeStream> => {
    while (streams.length <= index) {
      await new Promise<void>((resolve) => waiters.push(resolve))
    }
    return streams[index] as FakeStream
  }
  return { ...connected, streams, stream }
}

export const frames = {
  active: (cursor: string | null, heartbeatMs = 5_000, truncated = false) =>
    [EVENTS_ACTIVE_METHOD, { cursor, truncated, heartbeatMs }] as const,
  event: (eventId: string, cursor: string | null, data: Record<string, unknown> = {}) =>
    [
      EVENTS_EVENT_METHOD,
      { eventId, name: 'ticks', timestamp: '2026-11-28T00:00:00.000Z', data, cursor },
    ] as const,
  heartbeat: (cursor: string | null) => [EVENTS_HEARTBEAT_METHOD, { cursor }] as const,
  error: (code: number, message: string) =>
    [EVENTS_ERROR_METHOD, { error: { code, message } }] as const,
  terminated: (code: number, message: string) =>
    [EVENTS_TERMINATED_METHOD, { error: { code, message } }] as const,
}

/** Reads watch items in the background; `next(n)` waits until `n` items have arrived. */
export function collect(stream: ReadableStream<WatchItem>) {
  const items: Array<WatchItem> = []
  const reader = stream.getReader()
  let failure: unknown
  let done = false
  const finished = (async () => {
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        items.push(next.value)
      }
    } catch (error) {
      failure = error
    } finally {
      done = true
    }
  })()
  return {
    items,
    reader,
    finished,
    get failure() {
      return failure
    },
    get done() {
      return done
    },
  }
}

/** Ids of the event items, in order. */
export const eventIDs = (items: Array<WatchItem>) =>
  items.flatMap((item) => (item.type === 'event' ? [item.event.eventId] : []))

/** Cursor sent by each request of `method`. */
export function sentCursors(sent: Array<ClientMessage>, method: string) {
  return sent
    .filter((message) => (message as { method?: string }).method === method)
    .map((message) => (message as { params: { cursor: string | null } }).params.cursor)
}

/**
 * Lets queued I/O and continuations run without moving the (fake) clock. Bounded by wall time, not
 * loop turns, so a slow CI runner gets the same budget (tests fake only setTimeout).
 */
export async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error('Condition not met')
    }
    await new Promise((resolve) => setImmediate(resolve))
  }
}

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
}

export const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)
