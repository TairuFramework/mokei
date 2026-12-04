import type { ContextClient } from '@mokei/context-client'
import type { ProtocolVersion } from '@mokei/context-protocol'
import { afterEach, describe, expect, test } from 'vitest'

import { ALL_TOOL_NAMES } from '../support/interop/pagination-fixture.ts'
import {
  SDK_STDIO_SERVER_PAGINATION_PATH,
  spawnMokeiStdioClient,
} from '../support/interop/servers.ts'

describe('tools/list pagination interop against the SDK v2 server', () => {
  let disposeClient: (() => Promise<void>) | null = null

  afterEach(async () => {
    if (disposeClient != null) {
      await disposeClient()
      disposeClient = null
    }
  })

  for (const protocolVersion of ['2025-11-25', '2026-07-28'] satisfies Array<ProtocolVersion>) {
    test(`walks every page on ${protocolVersion}`, async () => {
      const spawned = await spawnMokeiStdioClient(SDK_STDIO_SERVER_PAGINATION_PATH, protocolVersion)
      disposeClient = spawned.dispose
      const client: ContextClient = spawned.client

      const result = await client.listTools()

      expect(result.tools.map((tool) => tool.name)).toEqual(ALL_TOOL_NAMES)
      expect(result.nextCursor).toBeUndefined()
    })
  }
})
