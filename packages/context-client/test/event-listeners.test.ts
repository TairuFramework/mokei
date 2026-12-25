import { DirectTransports } from '@enkaku/transport'
import type { ClientMessage, ServerMessage } from '@mokei/context-protocol'
import { getMokeiLogger } from '@mokei/logger'
import { expect, test, vi } from 'vitest'

import { ContextClient } from '../src/client.js'

async function runWithFailingListeners(): Promise<void> {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const client = new ContextClient({
    protocolVersion: '2025-11-25',
    transport: transports.client,
  })
  for (const name of ['initialized', 'log', 'elicitationComplete', 'closed'] as const) {
    client.events.on(name, () => {
      throw new TypeError(`${name} listener failed`)
    })
  }

  const initialized = client.initialize()
  const request = await transports.server.read()
  await transports.server.write({
    jsonrpc: '2.0',
    id: request.value?.id,
    result: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      serverInfo: { name: 'test', version: '0.0.0' },
    },
  } as ServerMessage)
  await initialized
  await transports.server.read()

  await transports.server.write({
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: { level: 'info', data: 'hello' },
  })
  await transports.server.write({
    jsonrpc: '2.0',
    method: 'notifications/elicitation/complete',
    params: { elicitationId: 'elicitation-1' },
  })
  await transports.server.write({ jsonrpc: '2.0', id: 1, method: 'ping' })
  await expect(transports.server.read()).resolves.toMatchObject({ value: { id: 1, result: {} } })

  await client.dispose()
  await transports.dispose()
}

const FAILURES = [
  { event: 'initialized', name: 'TypeError' },
  { event: 'log', name: 'TypeError' },
  { event: 'elicitationComplete', name: 'TypeError' },
  { event: 'closed', name: 'TypeError' },
]

function captureFailures(): Array<unknown> {
  const failures: Array<unknown> = []
  vi.spyOn(getMokeiLogger('mcp'), 'warn').mockImplementation((...args: Array<unknown>) => {
    failures.push(args[1])
  })
  return failures
}

test('failing event listeners are logged and the client keeps answering', async () => {
  const failures = captureFailures()
  try {
    await runWithFailingListeners()
    await vi.waitFor(() => expect(failures).toEqual(FAILURES))
  } finally {
    vi.restoreAllMocks()
  }
})
