import type { ContextClient } from '@mokei/context-client'
import { META_CLIENT_CAPABILITIES, META_PROTOCOL_VERSION } from '@mokei/context-protocol'
import { afterEach, describe, expect, test } from 'vitest'

import { checkMokeiClient } from '../support/interop/expectations.ts'
import {
  type BlockingHTTPServer,
  connectMokeiHTTPClient,
  type RunningHTTPServer,
  startBlockingHTTPServer,
  startMokeiHTTPServer,
} from '../support/interop/servers.ts'

describe('mokei over Streamable HTTP on 2026-07-28', () => {
  let server: RunningHTTPServer | null = null
  let client: ContextClient | null = null

  afterEach(async () => {
    await client?.dispose()
    client = null
    await server?.dispose()
    server = null
  })

  test('serves the shared fixture surface', async () => {
    server = await startMokeiHTTPServer(['2026-07-28'])
    client = connectMokeiHTTPClient(server.url, '2026-07-28')
    await checkMokeiClient(client, { protocolVersion: '2026-07-28' })
  })

  test('answers server/discover', async () => {
    server = await startMokeiHTTPServer(['2026-07-28'])
    client = connectMokeiHTTPClient(server.url, '2026-07-28')

    const discovered = await client.discover()
    expect(discovered.resultType).toBe('complete')
    expect(discovered.supportedVersions).toEqual(['2026-07-28'])
    expect(discovered.capabilities.tools).toBeDefined()
  })

  test('carries the required result envelope and caching hints', async () => {
    server = await startMokeiHTTPServer(['2026-07-28'])
    client = connectMokeiHTTPClient(server.url, '2026-07-28')

    const listed = (await client.listTools()) as unknown as Record<string, unknown>
    expect(listed.resultType).toBe('complete')
    expect(listed.ttlMs).toBe(0)
    expect(listed.cacheScope).toBe('private')
  })

  test('no response on the exchange carries Mcp-Session-Id', async () => {
    server = await startMokeiHTTPServer(['2026-07-28'])
    const responses: Array<Response> = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await original(input, init)
      responses.push(response)
      return response
    }) as typeof globalThis.fetch
    try {
      client = connectMokeiHTTPClient(server.url, '2026-07-28')
      await client.listTools()
    } finally {
      globalThis.fetch = original
    }
    expect(responses.length).toBeGreaterThan(0)
    for (const response of responses) {
      expect(response.headers.get('Mcp-Session-Id')).toBeNull()
    }
  })

  test('tears the exchange down when the caller hangs up', async () => {
    let blocking: BlockingHTTPServer | null = null
    try {
      blocking = await startBlockingHTTPServer()
      const controller = new AbortController()
      const pending = fetch(blocking.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': blocking.toolName,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: blocking.toolName,
            arguments: {},
            _meta: {
              [META_PROTOCOL_VERSION]: '2026-07-28',
              [META_CLIENT_CAPABILITIES]: {},
            },
          },
        }),
        signal: controller.signal,
      })
      pending.catch(() => {})

      await blocking.toolCalled
      controller.abort()

      const outcome = await Promise.race([
        blocking.serverDisposed.then(() => 'disposed'),
        new Promise((resolve) => setTimeout(() => resolve('still running'), 3000)),
      ])
      expect(outcome).toBe('disposed')
    } finally {
      await blocking?.dispose()
    }
  })
})
