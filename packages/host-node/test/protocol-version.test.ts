import { fileURLToPath } from 'node:url'
import { UnsupportedProtocolVersionError } from '@mokei/context-client'
import type { ProtocolVersion } from '@mokei/context-protocol'
import { createTool } from '@mokei/context-server'
import { afterEach, describe, expect, test, vi } from 'vitest'

import type { HostClient } from '../src/daemon.js'
import { NodeContextHost, spawnHostedContext } from '../src/node-host.js'
import { ProxyHost } from '../src/proxy.js'
import * as spawnModule from '../src/spawn.js'

const ECHO_SERVER = fileURLToPath(new URL('./fixtures/echo-server.mjs', import.meta.url))

describe('ContextHost protocol version', () => {
  let host: NodeContextHost | null = null

  afterEach(async () => {
    await host?.dispose()
    host = null
  })

  test('addLocalContext defaults to auto, resolving the newest revision the server serves', async () => {
    host = new NodeContextHost()
    const client = await host.addLocalContext({
      key: 'echo',
      command: process.execPath,
      args: [ECHO_SERVER],
    })
    await client.listTools()
    expect(client.protocolVersion).toBe('2026-07-28')
  })

  test('addLocalContext honours an explicit revision', async () => {
    host = new NodeContextHost()
    const client = await host.addLocalContext({
      key: 'echo',
      command: process.execPath,
      args: [ECHO_SERVER],
      protocolVersion: '2025-11-25',
    })
    await client.listTools()
    expect(client.protocolVersion).toBe('2025-11-25')
  })

  const directConfig = {
    name: 'direct',
    version: '1.0.0',
    protocolVersions: ['2026-07-28', '2025-11-25'] as Array<ProtocolVersion>,
    tools: {
      ping: createTool({
        description: 'Reply with pong',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: () => ({ content: [{ type: 'text' as const, text: 'pong' }] }),
      }),
    },
  }

  test('addDirectContext defaults to auto, resolving the newest revision the server serves', async () => {
    host = new NodeContextHost()
    const client = host.addDirectContext({ key: 'direct', config: directConfig })
    await client.listTools()
    expect(client.protocolVersion).toBe('2026-07-28')
  })

  test('the default falls back to 2025-11-25 against a server that serves it only', async () => {
    host = new NodeContextHost()
    const client = host.addDirectContext({
      key: 'direct',
      config: { ...directConfig, protocolVersions: ['2025-11-25'] },
    })
    await client.listTools()
    expect(client.protocolVersion).toBe('2025-11-25')
  })

  test('addDirectContext honours an explicit revision', async () => {
    host = new NodeContextHost()
    const client = host.addDirectContext({
      key: 'direct',
      protocolVersion: '2025-11-25',
      config: directConfig,
    })
    await client.listTools()
    expect(client.protocolVersion).toBe('2025-11-25')
  })

  test('addHTTPContext defaults to auto, leaving the revision unresolved until a request', async () => {
    host = new NodeContextHost()
    const client = await host.addHTTPContext({
      key: 'remote',
      url: 'https://mcp.example.com/api',
    })
    expect(() => client.protocolVersion).toThrow(
      "The 'auto' protocol version has not been resolved yet",
    )
  })

  test('addHTTPContext honours an explicit revision', async () => {
    host = new NodeContextHost()
    const client = await host.addHTTPContext({
      key: 'remote',
      url: 'https://mcp.example.com/api',
      protocolVersion: '2025-11-25',
    })
    expect(client.protocolVersion).toBe('2025-11-25')
  })
})

describe('ProxyHost protocol version', () => {
  function stubProxyHost(): { proxy: ProxyHost; getSpawnParam: () => Record<string, unknown> } {
    let spawnParam: Record<string, unknown> = {}
    const client = {
      createChannel: (_name: string, args: { param: Record<string, unknown> }) => {
        spawnParam = args.param
        return {
          readable: new ReadableStream(),
          writable: new WritableStream(),
          close: () => {},
        }
      },
      dispose: async () => {},
    }
    return {
      proxy: new ProxyHost({ client: client as unknown as HostClient }),
      getSpawnParam: () => spawnParam,
    }
  }

  test('spawn keeps the revision local and out of the daemon param', async () => {
    const { proxy, getSpawnParam } = stubProxyHost()
    const client = await proxy.spawn({
      key: 'proxied',
      command: 'server',
      protocolVersion: '2025-11-25',
    })

    expect(client.protocolVersion).toBe('2025-11-25')
    expect(getSpawnParam()).toMatchObject({ command: 'server' })
    expect(getSpawnParam()).not.toHaveProperty('protocolVersion')

    await proxy.dispose()
  })

  test('spawn defaults to auto', async () => {
    const { proxy } = stubProxyHost()
    const client = await proxy.spawn({ key: 'proxied', command: 'server' })

    expect(() => client.protocolVersion).toThrow(
      "The 'auto' protocol version has not been resolved yet",
    )

    await proxy.dispose()
  })
})

describe('spawnHostedContext protocol version validation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('an unsupported pin throws before any child process is spawned', async () => {
    const spawnSpy = vi.spyOn(spawnModule, 'spawnContextServer')

    await expect(
      spawnHostedContext({
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        protocolVersion: 'not-a-real-version' as ProtocolVersion,
      }),
    ).rejects.toThrow(UnsupportedProtocolVersionError)

    expect(spawnSpy).not.toHaveBeenCalled()
  })
})

describe('ProxyHost disposal', () => {
  test('disposes the daemon client on dispose() and on abort', async () => {
    for (const teardown of ['dispose', 'abort'] as const) {
      const dispose = vi.fn(async () => {})
      const proxy = new ProxyHost({ client: { dispose } as unknown as HostClient })
      if (teardown === 'dispose') {
        await proxy.dispose()
      } else {
        proxy.abort('test')
        await proxy.disposed
      }
      expect(dispose).toHaveBeenCalledOnce()
    }
  })
})
