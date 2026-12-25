import { DirectTransports } from '@enkaku/transport'
import type { ClientMessage, ServerMessage } from '@mokei/context-protocol'
import { getMokeiLogger } from '@mokei/logger'
import { expect, test, vi } from 'vitest'

import { ContextServer } from '../src/index.js'

async function runWithFailingListeners(): Promise<void> {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const server = new ContextServer({
    name: 'test',
    version: '0.0.0',
    protocolVersions: ['2025-11-25'],
    transport: transports.server,
  })
  for (const name of ['initialize', 'initialized', 'log'] as const) {
    server.events.on(name, () => {
      throw new Error(`${name} listener failed`)
    })
  }

  await transports.client.write({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '0.0.0' },
    },
  })
  await expect(transports.client.read()).resolves.toMatchObject({
    value: { id: 1, result: { protocolVersion: '2025-11-25' } },
  })
  await transports.client.write({ jsonrpc: '2.0', method: 'notifications/initialized' })
  server.log({ level: 'info', data: 'hello' })
  await transports.client.write({ jsonrpc: '2.0', id: 2, method: 'ping' })
  await expect(transports.client.read()).resolves.toMatchObject({ value: { id: 2, result: {} } })

  await transports.dispose()
}

const FAILURES = [
  'initialize listener failed',
  'initialized listener failed',
  'log listener failed',
]

function captureFailures(): Array<string> {
  const failures: Array<string> = []
  vi.spyOn(getMokeiLogger('mcp'), 'warn').mockImplementation((...args: Array<unknown>) => {
    const { error } = args[1] as { error: Error }
    failures.push(error.message)
  })
  return failures
}

test('failing event listeners are logged and the server keeps answering', async () => {
  const failures = captureFailures()
  try {
    await runWithFailingListeners()
    await vi.waitFor(() => expect(failures.sort()).toEqual(FAILURES))
  } finally {
    vi.restoreAllMocks()
  }
})
