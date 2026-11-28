import { Transport } from '@enkaku/transport'
import type { ContextClient } from '@mokei/context-client'
import {
  type ClientMessage,
  EVENTS,
  INVALID_PARAMS,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  type ServerMessage,
} from '@mokei/context-protocol'
import { ContextServer, createSubscriptionHub, type ServerTransport } from '@mokei/context-server'
import { createEventsClient, type WatchItem } from '@mokei/extension-events-client'
import { serveHTTP } from '@mokei/http-server'
import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  createEventsFixture,
  type EventsFixture,
  LATE_DEFINITION,
  POLL_ONLY_TYPE,
  TICK_TYPE,
} from '../support/events-fixture.ts'
import { connectMokeiHTTPClient } from '../support/interop/servers.ts'

type EventsHTTPServer = { url: string; fixture: EventsFixture; dispose: () => Promise<void> }

/**
 * Serves the Events fixture over Streamable HTTP, with a durable subscription hub so
 * `subscriptions/listen` (and with it `notifications/events/list_changed`) works. The hub and
 * every per-POST server are given the same extension object: the hub attaches it by identity.
 *
 * The hub's producer events come from an inert `ContextServer` that never serves a request, the
 * same trick as `startMokeiSubscriptionsHTTPServer`: it provides an `EventsSource` without a
 * dependency on `@sozai/event`.
 */
async function startEventsHTTPServer(): Promise<EventsHTTPServer> {
  const fixture = createEventsFixture()
  const eventsSource = new ContextServer({
    name: 'events-http-inert',
    version: '1.0.0',
    protocolVersions: ['2026-07-28'],
    transport: new Transport<ClientMessage, ServerMessage>({
      stream: {
        readable: new ReadableStream<ClientMessage>({}),
        writable: new WritableStream<ServerMessage>({ write() {} }),
      },
    }) as ServerTransport,
  })
  const hub = createSubscriptionHub({
    events: eventsSource.events,
    extensions: [fixture.extension],
  })
  const result = await serveHTTP({
    createServer: ({ transport, subscriptionHub, connectionID }) =>
      new ContextServer({ ...fixture.config, transport, subscriptionHub, connectionID }),
    subscriptionHub: hub,
    port: 0,
    hostname: '127.0.0.1',
  })
  const port = Number(new URL(result.server.url).port)
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    fixture,
    dispose: async () => {
      await result.dispose()
      await hub.dispose()
      await eventsSource.dispose()
    },
  }
}

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function setup(): Promise<{ server: EventsHTTPServer; client: ContextClient }> {
  const server = await startEventsHTTPServer()
  cleanup.push(() => server.dispose())
  const client = connectMokeiHTTPClient(server.url, '2026-07-28', { extensions: [EVENTS] })
  cleanup.push(() => client.dispose())
  return { server, client }
}

async function readItems(stream: ReadableStream<WatchItem>, count: number) {
  const reader = stream.getReader()
  const items: Array<WatchItem> = []
  try {
    while (items.length < count) {
      const next = await reader.read()
      if (next.done) break
      items.push(next.value)
    }
  } finally {
    await reader.cancel()
  }
  return items
}

/** Reads a JSON-RPC response from a JSON or single-message SSE body. */
async function readRPCResponse(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  if (!(response.headers.get('Content-Type') ?? '').includes('text/event-stream')) {
    return JSON.parse(text) as Record<string, unknown>
  }
  // Skips empty `data:` lines, such as a priming event's.
  const data = text
    .split('\n')
    .filter((line) => line.startsWith('data:') && line.slice('data:'.length).trim() !== '')
    .map((line) => JSON.parse(line.slice('data:'.length)) as Record<string, unknown>)
  const message = data.find((entry) => 'result' in entry || 'error' in entry)
  if (message == null) throw new Error(`No JSON-RPC response in ${text}`)
  return message
}

describe('Events over Streamable HTTP', () => {
  test('stateless HTTP stream and poll', async () => {
    const { server, client } = await setup()
    const events = createEventsClient(client)
    const stopTicking = server.fixture.startTicking(50)
    cleanup.push(stopTicking)

    const streamed = await readItems(events.watch({ name: TICK_TYPE, mode: 'stream' }), 3)
    expect(streamed.map((item) => item.type)).toEqual(['event', 'event', 'event'])
    for (const item of streamed) {
      if (item.type === 'event') expect(item.event.name).toBe(TICK_TYPE)
    }

    const head = await events.poll({ name: POLL_ONLY_TYPE, arguments: {}, cursor: null })
    expect(head.events).toEqual([])
    expect(head.cursor).toEqual(expect.any(String))
    await vi.waitFor(
      async () => {
        const next = await events.poll({ name: POLL_ONLY_TYPE, arguments: {}, cursor: head.cursor })
        expect(next.events.length).toBeGreaterThan(0)
        for (const event of next.events) expect(event.name).toBe(POLL_ONLY_TYPE)
      },
      { timeout: 5_000, interval: 100 },
    )

    const polled = await readItems(events.watch({ name: POLL_ONLY_TYPE, mode: 'poll' }), 1)
    expect(polled[0]).toMatchObject({ type: 'event', event: { name: POLL_ONLY_TYPE } })
  }, 30_000)

  test('events/* over a 2025-11-25 HTTP session is METHOD_NOT_FOUND like an unknown method', async () => {
    // Raw fetch: a `ContextClient` on `2025-11-25` refuses `events/*` locally, so it would never
    // reach the server this test is about.
    const { server } = await setup()
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    const initialized = await fetch(server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'events-http-test', version: '1.0.0' },
        },
      }),
    })
    expect(initialized.status).toBe(200)
    const sessionID = initialized.headers.get('Mcp-Session-Id')
    expect(sessionID).toEqual(expect.any(String))
    expect(await readRPCResponse(initialized)).toMatchObject({
      result: { protocolVersion: '2025-11-25' },
    })
    const sessionHeaders = {
      ...headers,
      'Mcp-Session-Id': sessionID as string,
      'MCP-Protocol-Version': '2025-11-25',
    }
    const acknowledged = await fetch(server.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    expect(acknowledged.status).toBe(202)

    // A `2025-11-25` message for a method outside that revision fails message validation, and is
    // then classified: `events/*` and `skills/*` get the same `METHOD_NOT_FOUND` as a made-up
    // method, in a `200` like any other JSON-RPC error on a session.
    const calls = [
      { method: 'unknown/method', params: {} },
      { method: 'events/list', params: {} },
      { method: 'events/poll', params: { name: TICK_TYPE, arguments: {}, cursor: null } },
      { method: 'events/stream', params: { name: TICK_TYPE, arguments: {}, cursor: null } },
      { method: 'skills/list', params: {} },
    ]
    let id = 2
    for (const call of calls) {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id, ...call }),
      })
      expect(response.status).toBe(200)
      expect(await readRPCResponse(response)).toMatchObject({
        id,
        error: { code: METHOD_NOT_FOUND, message: `Unsupported method: ${call.method}` },
      })
      id++
    }

    // A served method whose message fails its schema is INVALID_PARAMS; a malformed envelope
    // stays INVALID_REQUEST.
    for (const [frame, code] of [
      [{ method: 'tools/call', params: { arguments: {} } }, INVALID_PARAMS],
      [{ method: 'tools/list', params: [] }, INVALID_REQUEST],
    ] as const) {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: sessionHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id, ...frame }),
      })
      expect(response.status).toBe(200)
      expect(await readRPCResponse(response)).toMatchObject({ id, error: { code } })
      id++
    }
  }, 30_000)

  test('list_changed reaches onListChanged over HTTP listen', async () => {
    const { server, client } = await setup()
    const events = createEventsClient(client)
    await client.discover()
    const listener = vi.fn()
    cleanup.push(events.onListChanged(listener))
    await vi.waitFor(() => {
      expect(client.subscriptionFilter).toMatchObject({ eventsListChanged: true })
    })
    // The listen stream may still be opening on the server; define until a notification lands.
    await vi.waitFor(
      () => {
        server.fixture.catalog.define(LATE_DEFINITION)
        expect(listener).toHaveBeenCalled()
      },
      { timeout: 5_000, interval: 200 },
    )
    const types = await events.listAllEvents()
    expect(types.map((type) => type.name)).toContain(LATE_DEFINITION.name)
  }, 30_000)
})
