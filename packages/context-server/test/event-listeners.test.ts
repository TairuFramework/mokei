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
      throw new TypeError(`${name} listener failed`)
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
  { event: 'initialize', name: 'TypeError' },
  { event: 'initialized', name: 'TypeError' },
  { event: 'log', name: 'TypeError' },
]

function captureFailures(): Array<unknown> {
  const failures: Array<unknown> = []
  vi.spyOn(getMokeiLogger('mcp'), 'warn').mockImplementation((...args: Array<unknown>) => {
    failures.push(args[1])
  })
  return failures
}

test('failing event listeners are logged and the server keeps answering', async () => {
  const failures = captureFailures()
  try {
    await runWithFailingListeners()
    await vi.waitFor(() => {
      expect(failures).toHaveLength(FAILURES.length)
      expect(failures).toEqual(expect.arrayContaining(FAILURES))
    })
  } finally {
    vi.restoreAllMocks()
  }
})
