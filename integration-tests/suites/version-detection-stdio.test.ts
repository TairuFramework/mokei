import { UNSUPPORTED_PROTOCOL_VERSION } from '@mokei/context-protocol'
import { spawnHostedContext } from '@mokei/host-node'
import { describe, expect, test } from 'vitest'

import {
  MOKEI_STDIO_SERVER_2025_11_25_PATH,
  MOKEI_STDIO_SERVER_2026_07_28_PATH,
  MOKEI_STDIO_SERVER_BOTH_PATH,
  REFUSING_STDIO_SERVER_PATH,
} from '../support/interop/servers.ts'

describe('protocol version detection over stdio', () => {
  test("'auto' falls back to 2025-11-25 against a handshake-only server", async () => {
    const context = await spawnHostedContext({
      command: process.execPath,
      args: [MOKEI_STDIO_SERVER_2025_11_25_PATH],
      protocolVersion: 'auto',
      stderr: 'inherit',
    })
    try {
      const tools = await context.client.listTools()
      expect(context.client.protocolVersion).toBe('2025-11-25')
      expect(tools.tools.map((tool) => tool.name)).toEqual(['echo', 'sum'])
    } finally {
      await context.disposer.dispose()
    }
  })

  test("'auto' selects 2026-07-28 against a server that offers it", async () => {
    const context = await spawnHostedContext({
      command: process.execPath,
      args: [MOKEI_STDIO_SERVER_2026_07_28_PATH],
      protocolVersion: 'auto',
      stderr: 'inherit',
    })
    try {
      const tools = await context.client.listTools()
      expect(context.client.protocolVersion).toBe('2026-07-28')
      expect(tools.tools.map((tool) => tool.name)).toEqual(['echo', 'sum'])
    } finally {
      await context.disposer.dispose()
    }
  })

  test('a 2025-11-25 client works against a server serving both revisions', async () => {
    const context = await spawnHostedContext({
      command: process.execPath,
      args: [MOKEI_STDIO_SERVER_BOTH_PATH],
      protocolVersion: '2025-11-25',
      stderr: 'inherit',
    })
    try {
      const tools = await context.client.listTools()
      expect(context.client.protocolVersion).toBe('2025-11-25')
      expect(tools.tools.map((tool) => tool.name)).toEqual(['echo', 'sum'])
    } finally {
      await context.disposer.dispose()
    }
  })

  test('a 2026-07-28-pinned client works against a server serving both revisions', async () => {
    const context = await spawnHostedContext({
      command: process.execPath,
      args: [MOKEI_STDIO_SERVER_BOTH_PATH],
      protocolVersion: '2026-07-28',
      stderr: 'inherit',
    })
    try {
      const tools = await context.client.listTools()
      expect(context.client.protocolVersion).toBe('2026-07-28')
      expect(tools.tools.map((tool) => tool.name)).toEqual(['echo', 'sum'])
    } finally {
      await context.disposer.dispose()
    }
  })

  test('a 2026-07-28-pinned client fails actionably against a handshake-only server', async () => {
    const context = await spawnHostedContext({
      command: process.execPath,
      args: [MOKEI_STDIO_SERVER_2025_11_25_PATH],
      protocolVersion: '2026-07-28',
      stderr: 'inherit',
    })
    try {
      await expect(context.client.listTools()).rejects.toMatchObject({
        code: UNSUPPORTED_PROTOCOL_VERSION,
        data: { supported: ['2025-11-25'] },
      })
    } finally {
      await context.disposer.dispose()
    }
  })

  test('a client whose setup fails reaps the server process', async () => {
    let onExited: () => void = () => {}
    const exited = new Promise<void>((resolve) => {
      onExited = resolve
    })
    const context = await spawnHostedContext({
      command: process.execPath,
      args: [REFUSING_STDIO_SERVER_PATH],
      protocolVersion: 'auto',
      stderr: 'inherit',
      onExit: onExited,
    })
    try {
      await expect(context.client.listTools()).rejects.toMatchObject({
        message: 'Unsupported method: initialize',
      })
      await expect(
        Promise.race([
          exited.then(() => 'exited'),
          new Promise((resolve) => setTimeout(() => resolve('still running'), 3000)),
        ]),
      ).resolves.toBe('exited')
    } finally {
      await context.disposer.dispose()
    }
  })
})
