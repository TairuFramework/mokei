import { type Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import type { ProtocolVersion } from '@mokei/context-protocol'
import { afterEach, describe, test } from 'vitest'

import { checkSDKClient } from '../support/interop/expectations.ts'
import {
  createSDKClient,
  MOKEI_STDIO_SERVER_2026_07_28_PATH,
  MOKEI_STDIO_SERVER_PATH,
  type RunningHTTPServer,
  startMokeiHTTPServer,
} from '../support/interop/servers.ts'

type MokeiServerRow = {
  protocolVersion: ProtocolVersion
  stdioServerPath: string
  startHTTPServer: () => Promise<RunningHTTPServer>
}

const ROWS: ReadonlyArray<MokeiServerRow> = [
  {
    protocolVersion: '2025-11-25',
    stdioServerPath: MOKEI_STDIO_SERVER_PATH,
    startHTTPServer: () => startMokeiHTTPServer(),
  },
  {
    protocolVersion: '2026-07-28',
    stdioServerPath: MOKEI_STDIO_SERVER_2026_07_28_PATH,
    startHTTPServer: () => startMokeiHTTPServer(['2026-07-28']),
  },
]

describe.each(ROWS)('SDK v2 client against the mokei server on $protocolVersion', (row) => {
  let httpServer: RunningHTTPServer | null = null
  let client: Client | null = null

  afterEach(async () => {
    if (client != null) {
      await client.close()
      client = null
    }
    if (httpServer != null) {
      await httpServer.dispose()
      httpServer = null
    }
  })

  test('over stdio', async () => {
    client = createSDKClient(row.protocolVersion)
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [row.stdioServerPath] }),
    )
    await checkSDKClient(client, { protocolVersion: row.protocolVersion })
  })

  test('over Streamable HTTP', async () => {
    httpServer = await row.startHTTPServer()
    client = createSDKClient(row.protocolVersion)
    await client.connect(new StreamableHTTPClientTransport(new URL(httpServer.url)))
    await checkSDKClient(client, { protocolVersion: row.protocolVersion })
  })
})
