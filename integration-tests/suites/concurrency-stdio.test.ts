import { afterEach, describe, expect, test } from 'vitest'

import {
  MOKEI_STDIO_SERVER_CONCURRENCY_PATH,
  type SpawnedMokeiClient,
  spawnMokeiStdioClient,
} from '../support/interop/servers.ts'

const PROTOCOL_VERSION = '2026-07-28'

describe('concurrent request handling over stdio', () => {
  let spawned: SpawnedMokeiClient | null = null

  afterEach(async () => {
    if (spawned != null) {
      await spawned.dispose()
      spawned = null
    }
  })

  test('a quick tool call is answered while a slow one is still running', async () => {
    spawned = await spawnMokeiStdioClient(MOKEI_STDIO_SERVER_CONCURRENCY_PATH, PROTOCOL_VERSION)
    const { client } = spawned

    const serverStarted = client.callTool({ name: 'quick', arguments: {} } as never)
    await serverStarted

    const slow = client.callTool({ name: 'slow', arguments: {} } as never)
    slow.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 100))

    const startedAt = Date.now()
    const quick = await client.callTool({ name: 'quick', arguments: {} } as never)
    const elapsed = Date.now() - startedAt

    expect(quick.content[0]).toMatchObject({ type: 'text', text: 'quick' })
    expect(elapsed).toBeLessThan(1_000)

    await slow
  }, 15_000)
})
