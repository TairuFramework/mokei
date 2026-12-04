import { type Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import type { ContextClient } from '@mokei/context-client'
import { afterEach, describe, expect, test } from 'vitest'

import { MRTR_TOOL_NAME, rootsAnswer } from '../support/interop/mrtr-fixture.ts'
import {
  connectMokeiHTTPClient,
  createSDKClient,
  MOKEI_STDIO_SERVER_MRTR_PATH,
  type RunningHTTPServer,
  SDK_STDIO_SERVER_MRTR_PATH,
  spawnMokeiStdioClient,
  startMokeiMRTRHTTPServer,
  startSDKMRTRHTTPServer,
} from '../support/interop/servers.ts'

const ROOTS = [{ uri: 'file:///work', name: 'work' }]

const EXPECTED_CONTENT = [{ type: 'text', text: rootsAnswer(ROOTS.length) }]

function createRootsSDKClient(): Client {
  const client = createSDKClient('2026-07-28', { roots: {} })
  client.setRequestHandler('roots/list', () => ({ roots: ROOTS }))
  return client
}

describe('MRTR interop on 2026-07-28', () => {
  let httpServer: RunningHTTPServer | null = null
  let sdkClient: Client | null = null
  let disposeMokeiClient: (() => Promise<void>) | null = null
  let mokeiClient: ContextClient | null = null

  afterEach(async () => {
    if (sdkClient != null) {
      await sdkClient.close()
      sdkClient = null
    }
    if (disposeMokeiClient != null) {
      await disposeMokeiClient()
      disposeMokeiClient = null
    }
    if (mokeiClient != null) {
      await mokeiClient.dispose()
      mokeiClient = null
    }
    if (httpServer != null) {
      await httpServer.dispose()
      httpServer = null
    }
  })

  test('mokei client fulfils an SDK server suspension over stdio', async () => {
    const spawned = await spawnMokeiStdioClient(SDK_STDIO_SERVER_MRTR_PATH, '2026-07-28', {
      listRoots: ROOTS,
    })
    disposeMokeiClient = spawned.dispose
    const result = await spawned.client.callTool({ name: MRTR_TOOL_NAME, arguments: {} })
    expect(result.content).toEqual(EXPECTED_CONTENT)
  })

  test('mokei client fulfils an SDK server suspension over Streamable HTTP', async () => {
    httpServer = await startSDKMRTRHTTPServer()
    mokeiClient = connectMokeiHTTPClient(httpServer.url, '2026-07-28', { listRoots: ROOTS })
    const result = await mokeiClient.callTool({ name: MRTR_TOOL_NAME, arguments: {} })
    expect(result.content).toEqual(EXPECTED_CONTENT)
  })

  test('SDK client fulfils a mokei server suspension over stdio', async () => {
    sdkClient = createRootsSDKClient()
    await sdkClient.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [MOKEI_STDIO_SERVER_MRTR_PATH],
      }),
    )
    const result = await sdkClient.callTool({ name: MRTR_TOOL_NAME, arguments: {} })
    expect(result.content).toEqual(EXPECTED_CONTENT)
  })

  test('SDK client fulfils a mokei server suspension over Streamable HTTP', async () => {
    httpServer = await startMokeiMRTRHTTPServer()
    sdkClient = createRootsSDKClient()
    await sdkClient.connect(new StreamableHTTPClientTransport(new URL(httpServer.url)))
    const result = await sdkClient.callTool({ name: MRTR_TOOL_NAME, arguments: {} })
    expect(result.content).toEqual(EXPECTED_CONTENT)
  })
})
