import { DirectTransports } from '@enkaku/transport'
import { ContextClient } from '@mokei/context-client'
import type { ClientMessage, ServerMessage } from '@mokei/context-protocol'
import { getMokeiLogger } from '@mokei/logger'
import { Disposer, defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { ContextHost, type HostedContext } from '../src/index.js'

function hostedContext(): HostedContext {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  const client = new ContextClient({
    protocolVersion: '2025-11-25',
    transport: transports.client,
  })
  return {
    client: client as unknown as HostedContext['client'],
    disposer: new Disposer({ dispose: () => transports.dispose() }),
    tools: [],
  }
}

test('dispose() waits for every context and runs the dispose option when one context rejects', async () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const logError = vi.spyOn(getMokeiLogger('host'), 'error').mockImplementation(() => {})
  const order: Array<string> = []
  const failure = new Error('context failed to close')
  const closing = defer<void>()
  const host = new ContextHost({
    dispose: async () => {
      order.push('dispose option')
    },
  })
  const failing = hostedContext()
  const failingDispose = vi.spyOn(failing.disposer, 'dispose').mockRejectedValue(failure)
  const slow = hostedContext()
  vi.spyOn(slow.disposer, 'dispose').mockReturnValue(closing.promise)
  host.registerHostedContext({ key: 'failing', context: failing })
  host.registerHostedContext({ key: 'slow', context: slow })

  try {
    const disposed = host.dispose().then(() => order.push('disposed'))
    await vi.waitFor(() => expect(failingDispose).toHaveBeenCalledTimes(1))
    await new Promise<void>((resolve) => setImmediate(resolve))
    order.push('slow closed')
    closing.resolve()
    await disposed

    expect(order).toEqual(['slow closed', 'dispose option', 'disposed'])
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith(expect.any(String), {
      error: expect.objectContaining({ errors: [failure] }),
    })
    expect(consoleWarn).not.toHaveBeenCalled()
  } finally {
    vi.restoreAllMocks()
    await Promise.all([failing.disposer.dispose(), slow.disposer.dispose()])
  }
})

test('a failing event listener is logged and the context is added and removed', async () => {
  const failure = new Error('listener failed')
  const warn = vi.spyOn(getMokeiLogger('host'), 'warn').mockImplementation(() => {})
  const host = new ContextHost()
  for (const name of ['context:added', 'context:removed'] as const) {
    host.events.on(name, () => {
      throw failure
    })
  }
  try {
    host.addDirectContext({
      key: 'direct',
      config: { name: 'test', version: '0.0.0', protocolVersions: ['2025-11-25'] },
      protocolVersion: '2025-11-25',
    })
    expect(host.getContextKeys()).toEqual(['direct'])
    await host.remove('direct')
    expect(host.getContextKeys()).toEqual([])
    await vi.waitFor(() => {
      expect(warn.mock.calls.map((call: Array<unknown>) => call[1])).toEqual([
        { name: 'context:added', error: failure },
        { name: 'context:removed', error: failure },
      ])
    })
  } finally {
    warn.mockRestore()
    await host.dispose()
  }
})
