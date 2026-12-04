import {
  type Client,
  type ResourceUpdatedNotificationParams,
  StreamableHTTPClientTransport,
  SUBSCRIPTION_ID_META_KEY,
} from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import type { ContextClient } from '@mokei/context-client'
import { META_SUBSCRIPTION_ID } from '@mokei/context-protocol'
import { poll } from '@tejika/test'
import { afterEach, describe, expect, test } from 'vitest'

import {
  connectMokeiHTTPClient,
  createSDKClient,
  MOKEI_STDIO_SERVER_SUBSCRIPTIONS_PATH,
  type MokeiSubscriptionsHTTPServer,
  SDK_STDIO_SERVER_SUBSCRIPTIONS_PATH,
  spawnMokeiStdioSubscriptionClient,
  startMokeiSubscriptionsHTTPServer,
  startSDKSubscriptionsHTTPServer,
} from '../support/interop/servers.ts'
import { EMIT_TOOL_NAME, WATCHED_URI } from '../support/interop/subscriptions-fixture.ts'

type WireFrame = {
  id?: string | number
  method?: string
  result?: { resultType?: string; _meta?: Record<string, unknown> }
  params?: { _meta?: Record<string, unknown> }
}

function terminalFrames(frames: ReadonlyArray<WireFrame>): Array<WireFrame> {
  return frames.filter((frame) => frame.result?._meta?.[META_SUBSCRIPTION_ID] != null)
}

type SubscriptionHarness = {
  client: ContextClient
  emit: () => Promise<void>
  gracefulTeardown: () => Promise<void>
  frames: () => ReadonlyArray<WireFrame>
  dispose: () => Promise<void>
}

function captureListenFrames(): { frames: Array<WireFrame>; restore: () => void } {
  const frames: Array<WireFrame> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const isListen = typeof init?.body === 'string' && init.body.includes('"subscriptions/listen"')
    const response = await original(input, init)
    if (!isListen || response.body == null) {
      return response
    }
    const [toClient, toTap] = response.body.tee()
    void (async () => {
      const reader = toTap.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) {
            break
          }
          buffer += decoder.decode(value, { stream: true })
          let index = buffer.indexOf('\n')
          while (index !== -1) {
            const line = buffer.slice(0, index).trimEnd()
            buffer = buffer.slice(index + 1)
            if (line.startsWith('data:')) {
              const json = line.slice('data:'.length).trim()
              if (json.length > 0) {
                try {
                  frames.push(JSON.parse(json) as WireFrame)
                } catch {}
              }
            }
            index = buffer.indexOf('\n')
          }
        }
      } catch {}
    })()
    return new Response(toClient, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }) as typeof globalThis.fetch
  return {
    frames,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

type TransportRow = {
  name: string
  setup: () => Promise<SubscriptionHarness>
}

const ROWS: ReadonlyArray<TransportRow> = [
  {
    name: 'over stdio',
    setup: async () => {
      const spawned = await spawnMokeiStdioSubscriptionClient(SDK_STDIO_SERVER_SUBSCRIPTIONS_PATH)
      return {
        client: spawned.client,
        emit: async () => {
          await spawned.client.callTool({ name: EMIT_TOOL_NAME, arguments: {} })
        },
        gracefulTeardown: async () => {
          spawned.endInput()
        },
        frames: () => spawned.received as ReadonlyArray<WireFrame>,
        dispose: spawned.dispose,
      }
    },
  },
  {
    name: 'over Streamable HTTP',
    setup: async () => {
      const httpServer = await startSDKSubscriptionsHTTPServer()
      const capture = captureListenFrames()
      const client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')
      return {
        client,
        emit: async () => {
          httpServer.notify.resourceUpdated(WATCHED_URI)
          httpServer.notify.resourcesChanged()
        },
        gracefulTeardown: () => httpServer.closeHandler(),
        frames: () => capture.frames,
        dispose: async () => {
          await client.dispose()
          capture.restore()
          await httpServer.dispose()
        },
      }
    },
  },
]

describe.each(ROWS)('mokei subscriptions client against the SDK v2 server $name', (row) => {
  let harness: SubscriptionHarness | null = null

  afterEach(async () => {
    if (harness != null) {
      await harness.dispose()
      harness = null
    }
  })

  test('receives SDK v2 subscription notifications and the terminal result', async () => {
    harness = await row.setup()
    const { client } = harness

    const discovered = await client.discover()
    expect(discovered.capabilities.resources).toMatchObject({ subscribe: true, listChanged: true })

    await client.subscribeResource({ uri: WATCHED_URI })
    expect(client.subscriptionFilter).toEqual({
      toolsListChanged: true,
      promptsListChanged: true,
      resourcesListChanged: true,
      resourceSubscriptions: [WATCHED_URI],
    })

    const resourceUpdatedEvent = client.events.once('resourceUpdated')
    const listChangedEvent = client.events.once('resourcesListChanged')
    let deliveredSubscriptionID: unknown
    const perUriDelivered = new Promise<void>((resolve) => {
      client.onResourceUpdated(WATCHED_URI, (notification) => {
        deliveredSubscriptionID = (notification as { params?: { _meta?: Record<string, unknown> } })
          .params?._meta?.[META_SUBSCRIPTION_ID]
        resolve()
      })
    })

    await harness.emit()

    expect(await resourceUpdatedEvent).toEqual({ uri: WATCHED_URI })
    await perUriDelivered
    await listChangedEvent
    expect(
      typeof deliveredSubscriptionID === 'string' || typeof deliveredSubscriptionID === 'number',
    ).toBe(true)

    await harness.gracefulTeardown()
    const timeoutMs = 5_000
    const terminals = await poll(
      () => {
        const frames = terminalFrames(harness?.frames() ?? [])
        return frames.length > 0 ? frames : undefined
      },
      { timeoutMs, intervalMs: 25 },
    )
    if (terminals == null) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for a frame`)
    }
    expect(terminals).toHaveLength(1)
    const terminal = terminals[0]
    expect(terminal?.result?._meta?.[META_SUBSCRIPTION_ID]).toBe(deliveredSubscriptionID)
    expect(terminal?.id).toBe(deliveredSubscriptionID)
  })
})

type MokeiServerHarness = {
  client: Client
  emit: () => Promise<void>
  gracefulTeardown: () => Promise<void>
  dispose: () => Promise<void>
}

type MokeiServerRow = {
  name: string
  setup: () => Promise<MokeiServerHarness>
}

const MOKEI_SERVER_ROWS: ReadonlyArray<MokeiServerRow> = [
  {
    name: 'over stdio',
    setup: async () => {
      const client = createSDKClient('2026-07-28')
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [MOKEI_STDIO_SERVER_SUBSCRIPTIONS_PATH],
        }),
      )
      return {
        client,
        emit: async () => {
          await client.callTool({ name: EMIT_TOOL_NAME, arguments: {} })
        },
        gracefulTeardown: () => client.close(),
        dispose: () => client.close(),
      }
    },
  },
  {
    name: 'over Streamable HTTP',
    setup: async () => {
      const httpServer = await startMokeiSubscriptionsHTTPServer()
      const client = createSDKClient('2026-07-28')
      await client.connect(new StreamableHTTPClientTransport(new URL(httpServer.url)))
      return {
        client,
        emit: async () => {
          httpServer.notify.resourceUpdated(WATCHED_URI)
          httpServer.notify.resourcesListChanged()
        },
        gracefulTeardown: () => httpServer.endAllGracefully(),
        dispose: async () => {
          await client.close()
          await httpServer.dispose()
        },
      }
    },
  },
]

describe.each(MOKEI_SERVER_ROWS)('SDK v2 client against the mokei server $name', (row) => {
  let harness: MokeiServerHarness | null = null

  afterEach(async () => {
    if (harness != null) {
      await harness.dispose()
      harness = null
    }
  })

  test('opens a listen, receives notifications, and observes the graceful terminal', async () => {
    harness = await row.setup()
    const { client } = harness

    expect(client.getServerCapabilities()?.resources).toMatchObject({
      subscribe: true,
      listChanged: true,
    })

    const resourceUpdated = new Promise<ResourceUpdatedNotificationParams>((resolve) => {
      client.setNotificationHandler('notifications/resources/updated', (notification) => {
        resolve(notification.params)
      })
    })
    const listChanged = new Promise<void>((resolve) => {
      client.setNotificationHandler('notifications/resources/list_changed', () => {
        resolve()
      })
    })

    const subscription = await client.listen({
      resourceSubscriptions: [WATCHED_URI],
      resourcesListChanged: true,
    })
    expect(subscription.honoredFilter).toEqual({
      resourceSubscriptions: [WATCHED_URI],
      resourcesListChanged: true,
    })

    await harness.emit()

    expect(await resourceUpdated).toMatchObject({ uri: WATCHED_URI })
    await listChanged

    await harness.gracefulTeardown()
    expect(await subscription.closed).toBe('graceful')
  })
})

describe('two SDK v2 clients sharing a JSON-RPC request id (stateless HTTP, durable hub)', () => {
  test('each subscriber receives exactly its own delivery — no cross-delivery, no duplication', async () => {
    let httpServer: MokeiSubscriptionsHTTPServer | null = null
    let clientA: Client | null = null
    let clientB: Client | null = null

    try {
      httpServer = await startMokeiSubscriptionsHTTPServer()
      clientA = createSDKClient('2026-07-28')
      clientB = createSDKClient('2026-07-28')
      await clientA.connect(new StreamableHTTPClientTransport(new URL(httpServer.url)))
      await clientB.connect(new StreamableHTTPClientTransport(new URL(httpServer.url)))

      const receivedA: Array<ResourceUpdatedNotificationParams> = []
      const receivedB: Array<ResourceUpdatedNotificationParams> = []
      const firstA = new Promise<void>((resolve) => {
        clientA?.setNotificationHandler('notifications/resources/updated', (notification) => {
          receivedA.push(notification.params)
          resolve()
        })
      })
      const firstB = new Promise<void>((resolve) => {
        clientB?.setNotificationHandler('notifications/resources/updated', (notification) => {
          receivedB.push(notification.params)
          resolve()
        })
      })

      const filter = { resourceSubscriptions: [WATCHED_URI] }
      const subscriptionA = await clientA.listen(filter)
      const subscriptionB = await clientB.listen(filter)

      httpServer.notify.resourceUpdated(WATCHED_URI)

      await firstA
      await firstB

      expect(receivedA).toHaveLength(1)
      expect(receivedB).toHaveLength(1)
      expect(receivedA[0]).toMatchObject({ uri: WATCHED_URI })
      expect(receivedB[0]).toMatchObject({ uri: WATCHED_URI })

      expect(receivedA[0]?._meta?.[SUBSCRIPTION_ID_META_KEY]).toBe('listen:0')
      expect(receivedB[0]?._meta?.[SUBSCRIPTION_ID_META_KEY]).toBe('listen:0')

      await subscriptionA.close()
      await subscriptionB.close()
    } finally {
      await clientA?.close()
      await clientB?.close()
      await httpServer?.dispose()
    }
  })
})
