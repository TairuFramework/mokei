import type { ContextClient } from '@mokei/context-client'
import type { ProtocolVersion } from '@mokei/context-protocol'
import { spawnHostedContext } from '@mokei/host-node'
import { afterEach, describe, expect, test } from 'vitest'

import { checkMokeiClient } from '../support/interop/expectations.ts'
import {
  GREETING_TEXT,
  GREETING_URI,
  greetingMessage,
  HEADER_ECHO_INPUT_SCHEMA,
  HEADER_ECHO_UNANNOTATED_SCHEMA,
  type HeaderEchoSchema,
  headerEchoText,
  NON_ASCII_RESOURCE_REGISTERED_URI,
  NON_ASCII_RESOURCE_TEXT,
  NON_ASCII_RESOURCE_URI,
  SDK_RESOURCE_URIS,
  SDK_TOOL_NAMES,
} from '../support/interop/fixture.ts'
import {
  connectMokeiHTTPClient,
  type RunningHTTPServer,
  SDK_STDIO_SERVER_2026_07_28_PATH,
  SDK_STDIO_SERVER_PATH,
  startSDK20260728HTTPServer,
  startSDKHTTPServer,
} from '../support/interop/servers.ts'

type SDKServerRow = {
  protocolVersion: ProtocolVersion
  stdioServerPath: string
  startHTTPServer: () => Promise<RunningHTTPServer>
}

const ROWS: ReadonlyArray<SDKServerRow> = [
  {
    protocolVersion: '2025-11-25',
    stdioServerPath: SDK_STDIO_SERVER_PATH,
    startHTTPServer: startSDKHTTPServer,
  },
  {
    protocolVersion: '2026-07-28',
    stdioServerPath: SDK_STDIO_SERVER_2026_07_28_PATH,
    startHTTPServer: startSDK20260728HTTPServer,
  },
]

const EXPECTATIONS = { resourceURIs: SDK_RESOURCE_URIS, toolNames: SDK_TOOL_NAMES }

async function captureFetch(
  match: (body: string) => boolean,
  body: () => Promise<void>,
): Promise<Array<Headers>> {
  const sent: Array<Headers> = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body === 'string' && match(init.body)) {
      sent.push(new Headers(init.headers))
    }
    return await original(input, init)
  }) as typeof globalThis.fetch
  try {
    await body()
  } finally {
    globalThis.fetch = original
  }
  return sent
}

describe.each(ROWS)('mokei client against the SDK v2 server on $protocolVersion', (row) => {
  let httpServer: RunningHTTPServer | null = null
  let client: ContextClient | null = null

  afterEach(async () => {
    if (client != null) {
      await client.dispose()
      client = null
    }
    if (httpServer != null) {
      await httpServer.dispose()
      httpServer = null
    }
  })

  test('over stdio', async () => {
    const context = await spawnHostedContext({
      command: process.execPath,
      args: [row.stdioServerPath],
      protocolVersion: row.protocolVersion,
    })
    try {
      await checkMokeiClient(context.client, {
        protocolVersion: row.protocolVersion,
        ...EXPECTATIONS,
      })
    } finally {
      await context.disposer.dispose()
    }
  })

  test('over Streamable HTTP', async () => {
    httpServer = await row.startHTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, row.protocolVersion)
    await checkMokeiClient(client, { protocolVersion: row.protocolVersion, ...EXPECTATIONS })
  })
})

describe('mokei client against the SDK v2 server on 2026-07-28', () => {
  let httpServer: RunningHTTPServer | null = null
  let client: ContextClient | null = null

  afterEach(async () => {
    if (client != null) {
      await client.dispose()
      client = null
    }
    if (httpServer != null) {
      await httpServer.dispose()
      httpServer = null
    }
  })

  test('answers server/discover over Streamable HTTP', async () => {
    httpServer = await startSDK20260728HTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')

    const discovered = await client.discover()
    expect(discovered.supportedVersions).toEqual(['2026-07-28'])
    expect(discovered.capabilities.tools).toBeDefined()
  })

  test('answers server/discover over stdio', async () => {
    const context = await spawnHostedContext({
      command: process.execPath,
      args: [SDK_STDIO_SERVER_2026_07_28_PATH],
      protocolVersion: '2026-07-28',
    })
    try {
      const discovered = await context.client.discover()
      expect(discovered.supportedVersions).toEqual(['2026-07-28'])
      expect(discovered.capabilities.tools).toBeDefined()
    } finally {
      await context.disposer.dispose()
    }
  })

  test('sends Mcp-Name for every method that requires it', async () => {
    httpServer = await startSDK20260728HTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')

    const called = await client.callTool({ name: 'echo', arguments: { text: 'hello interop' } })
    expect(called.content).toEqual([{ type: 'text', text: 'hello interop' }])

    const prompt = await client.getPrompt({ name: 'greet', arguments: { name: 'Ada' } })
    expect(prompt.messages).toEqual([
      { role: 'user', content: { type: 'text', text: greetingMessage('Ada') } },
    ])

    const read = await client.readResource({ uri: GREETING_URI })
    expect(read.contents).toEqual([
      { uri: GREETING_URI, mimeType: 'text/plain', text: GREETING_TEXT },
    ])
  })

  test('reads a resource whose URI no header value can carry raw', async () => {
    httpServer = await startSDK20260728HTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')

    const read = await client.readResource({ uri: NON_ASCII_RESOURCE_URI })
    expect(read.contents).toEqual([
      {
        uri: NON_ASCII_RESOURCE_REGISTERED_URI,
        mimeType: 'text/plain',
        text: NON_ASCII_RESOURCE_TEXT,
      },
    ])
  })

  test('mirrors a plain x-mcp-header argument into Mcp-Param-*', async () => {
    httpServer = await startSDK20260728HTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')
    await client.listTools()

    const called = await client.callTool({ name: 'headerEcho', arguments: { tenant: 'acme' } })
    expect(called.content).toEqual([{ type: 'text', text: headerEchoText('acme', undefined) }])
  })

  test('Base64-wraps a non-Latin-1 x-mcp-header argument', async () => {
    httpServer = await startSDK20260728HTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')
    await client.listTools()

    const called = await client.callTool({ name: 'headerEcho', arguments: { tenant: '文書' } })
    expect(called.content).toEqual([{ type: 'text', text: headerEchoText('文書', undefined) }])
  })

  test('writes an integer x-mcp-header argument as canonical decimal', async () => {
    httpServer = await startSDK20260728HTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')
    await client.listTools()

    const called = await client.callTool({ name: 'headerEcho', arguments: { limit: 42 } })
    expect(called.content).toEqual([{ type: 'text', text: headerEchoText(undefined, 42) }])
  })

  test('sends Mcp-Method naming the method on every standard-header request', async () => {
    httpServer = await startSDK20260728HTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')
    const activeClient = client

    const sent = await captureFetch(
      (body) =>
        body.includes('"tools/call"') ||
        body.includes('"prompts/get"') ||
        body.includes('"resources/read"'),
      async () => {
        await activeClient.callTool({ name: 'echo', arguments: { text: 'hello interop' } })
        await activeClient.getPrompt({ name: 'greet', arguments: { name: 'Ada' } })
        await activeClient.readResource({ uri: GREETING_URI })
      },
    )

    expect(sent.map((headers) => headers.get('Mcp-Method'))).toEqual([
      'tools/call',
      'prompts/get',
      'resources/read',
    ])
  })

  test('sends no Mcp-Param-* header for an omitted annotated argument', async () => {
    httpServer = await startSDK20260728HTTPServer()
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')
    const activeClient = client
    await activeClient.listTools()

    const sent = await captureFetch(
      (body) => body.includes('"headerEcho"'),
      async () => {
        const called = await activeClient.callTool({ name: 'headerEcho', arguments: { limit: 7 } })
        expect(called.content).toEqual([{ type: 'text', text: headerEchoText(undefined, 7) }])
      },
    )

    expect(sent).toHaveLength(1)
    expect(sent[0]?.get('Mcp-Param-Limit')).toBe('7')
    expect(sent[0]?.get('Mcp-Param-Tenant')).toBeNull()
  })

  test('retries a tools/call after the peer schema gains an annotation', async () => {
    let schema: HeaderEchoSchema = HEADER_ECHO_UNANNOTATED_SCHEMA
    httpServer = await startSDK20260728HTTPServer({ headerEchoSchema: () => schema })
    client = connectMokeiHTTPClient(httpServer.url, '2026-07-28')
    const activeClient = client

    await activeClient.listTools()
    schema = HEADER_ECHO_INPUT_SCHEMA

    const sent = await captureFetch(
      (body) => body.includes('"headerEcho"') || body.includes('"tools/list"'),
      async () => {
        const called = await activeClient.callTool({
          name: 'headerEcho',
          arguments: { tenant: 'acme' },
        })
        expect(called.content).toEqual([{ type: 'text', text: headerEchoText('acme', undefined) }])
      },
    )

    expect(sent).toHaveLength(3)
    expect(sent[0]?.get('Mcp-Param-Tenant')).toBeNull()
    expect(sent[1]?.get('Mcp-Method')).toBe('tools/list')
    expect(sent[2]?.get('Mcp-Param-Tenant')).toBe('acme')
    expect(sent[2]?.get('Mcp-Param-Limit')).toBeNull()
  })
})
