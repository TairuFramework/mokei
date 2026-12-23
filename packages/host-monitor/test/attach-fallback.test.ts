import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@enkaku/server'
import { SocketTransport } from '@enkaku/socket'
import { HostErrors, type Protocol, protocol } from '@mokei/host-protocol'
import type * as LocalServer from '@tejika/server'
import { expect, test, vi } from 'vitest'

import { startMonitor } from '../src/index.js'

vi.mock('@tejika/server', async (importOriginal) => ({
  ...(await importOriginal<typeof LocalServer>()),
  serveStaticSPA: vi.fn(),
}))

const restart = /restart.*mokei daemon stop.*rerun/i

function startDaemon(socket: Socket, scenario: string) {
  if (scenario === 'no handler') {
    return serve({ transport: new SocketTransport({ socket }), requireAuth: false, handlers: {} })
  }
  if (scenario === 'invalid message') {
    return serve<Pick<Protocol, 'shutdown'>>({
      transport: new SocketTransport({ socket }),
      requireAuth: false,
      protocol: { shutdown: protocol.shutdown },
      handlers: { shutdown: async () => {} },
    })
  }
  return serve<Pick<Protocol, 'monitor.attach'>>({
    transport: new SocketTransport({ socket }),
    ...(scenario === 'access denied'
      ? { identity: { id: 'did:example:daemon' as const } }
      : { requireAuth: false as const }),
    handlers: {
      'monitor.attach': async () => {
        if (scenario === 'unavailable') throw HostErrors.create('MONITOR_UNAVAILABLE')
        if (scenario === 'bad URL')
          throw HostErrors.create('MONITOR_URL_INVALID', { message: 'bad URL' })
        throw new Error('private failure')
      },
    },
  })
}

test.each([
  ['no handler', restart],
  ['invalid message', restart],
  ['unavailable', restart],
  ['plain error', /^Handler execution failed$/],
  ['bad URL', /^bad URL$/],
  ['access denied', /^Access denied$/],
] as const)('monitor attachment with %s', async (scenario, expected) => {
  const directory = await mkdtemp(join(tmpdir(), 'mk-'))
  const socketPath = join(directory, 'd.sock')
  let daemon: { dispose(): Promise<void> } | undefined
  const listener = createServer((socket) => {
    daemon = startDaemon(socket, scenario)
  })
  try {
    listener.listen(socketPath)
    await once(listener, 'listening')
    await expect(startMonitor({ socketPath, port: 0 })).rejects.toThrow(expected)
  } finally {
    await daemon?.dispose()
    await listener[Symbol.asyncDispose]()
    await rm(directory, { recursive: true, force: true })
  }
})
