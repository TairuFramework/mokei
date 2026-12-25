import { DirectTransports } from '@enkaku/transport'
import type { ClientMessage, ServerMessage } from '@mokei/context-protocol'
import { getMokeiLogger } from '@mokei/logger'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { ContextHost } from '../src/index.js'

type AddContextParams = {
  host: ContextHost
  key: string
  dispose?: () => Promise<void>
}

function addContext(params: AddContextParams): DirectTransports<ServerMessage, ClientMessage> {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  params.host.createContext({
    key: params.key,
    transport: transports.client,
    protocolVersion: '2025-11-25',
    dispose: params.dispose,
  })
  return transports
}

test('dispose() closes a context that is removed at the same moment before it finishes', async () => {
  const order: Array<string> = []
  const cleanUp = defer<void>()
  const host = new ContextHost({
    dispose: async () => {
      order.push('dispose option')
    },
  })
  host.events.on('context:removed', ({ key }) => {
    order.push(`${key} removed`)
  })
  addContext({
    host,
    key: 'x',
    dispose: async () => {
      order.push('x closing')
      await cleanUp.promise
      order.push('x closed')
    },
  })

  const disposed = host.dispose().then(() => order.push('disposed'))
  const removed = host.remove('x')
  expect(host.getContextKeys()).toEqual([])
  await vi.waitFor(() => expect(order).toEqual(['x closing']))
  await new Promise<void>((resolve) => setImmediate(resolve))
  cleanUp.resolve()
  await Promise.all([disposed, removed])

  expect(order).toEqual(['x closing', 'x closed', 'x removed', 'dispose option', 'disposed'])
})

test('dispose() closes a context whose client closes at the same moment before it finishes', async () => {
  const order: Array<string> = []
  const cleanUp = defer<void>()
  const host = new ContextHost()
  host.events.on('context:removed', ({ key }) => {
    order.push(`${key} removed`)
  })
  addContext({
    host,
    key: 'x',
    dispose: async () => {
      await cleanUp.promise
      order.push('x closed')
    },
  })
  const { client } = host.getContext('x')

  const disposed = host.dispose().then(() => order.push('disposed'))
  client.events.fire('closed', { error: new Error('connection lost') })
  await new Promise<void>((resolve) => setImmediate(resolve))
  cleanUp.resolve()
  await disposed

  expect(order).toEqual(['x closed', 'x removed', 'disposed'])
})

test.each([
  { start: 'remove()', begin: (host: ContextHost) => void host.remove('x') },
  {
    start: 'a closed client',
    begin: (host: ContextHost) => {
      const { client } = host.getContext('x')
      client.events.fire('closed', { error: new Error('connection lost') })
    },
  },
])('dispose() waits for a removal that $start started before it', async ({ begin }) => {
  const order: Array<string> = []
  const cleanUp = defer<void>()
  const host = new ContextHost({
    dispose: async () => {
      order.push('dispose option')
    },
  })
  host.events.on('context:removed', ({ key }) => {
    order.push(`${key} removed`)
  })
  addContext({
    host,
    key: 'x',
    dispose: async () => {
      await cleanUp.promise
      order.push('x closed')
    },
  })
  addContext({ host, key: 'y' })

  begin(host)
  const disposed = host.dispose().then(() => order.push('disposed'))
  await vi.waitFor(() => expect(order).toEqual(['y removed']))
  await new Promise<void>((resolve) => setImmediate(resolve))
  cleanUp.resolve()
  await disposed

  expect(order).toEqual(['y removed', 'x closed', 'x removed', 'dispose option', 'disposed'])
})

test('dispose() closes every context and runs the dispose option when a clean-up fails', async () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const order: Array<string> = []
  const failure = new Error('clean-up failed')
  const cleanUp = defer<void>()
  const host = new ContextHost({
    dispose: async () => {
      order.push('dispose option')
    },
  })
  host.events.on('context:removed', ({ key }) => {
    order.push(`${key} removed`)
  })
  addContext({
    host,
    key: 'failing',
    dispose: async () => {
      throw failure
    },
  })
  addContext({ host, key: 'slow', dispose: () => cleanUp.promise })

  try {
    const disposed = host.dispose().then(() => order.push('disposed'))
    await vi.waitFor(() => expect(order).toEqual(['failing removed']))
    cleanUp.resolve()
    await disposed

    expect(order).toEqual(['failing removed', 'slow removed', 'dispose option', 'disposed'])
    expect(consoleWarn.mock.calls).toEqual([[expect.any(String), failure]])
  } finally {
    consoleWarn.mockRestore()
  }
})

test('a failing dispose option is reported on the console', async () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const failure = new Error('dispose option failed')
  const host = new ContextHost({
    dispose: async () => {
      throw failure
    },
  })
  try {
    await expect(host.dispose()).resolves.toBeUndefined()
    expect(consoleWarn.mock.calls).toEqual([[expect.any(String), failure]])
  } finally {
    consoleWarn.mockRestore()
  }
})

test('a failing event listener is logged and the context is added and removed', async () => {
  const failure = new TypeError('listener failed')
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
        { event: 'context:added', name: 'TypeError' },
        { event: 'context:removed', name: 'TypeError' },
      ])
    })
  } finally {
    warn.mockRestore()
    await host.dispose()
  }
})
