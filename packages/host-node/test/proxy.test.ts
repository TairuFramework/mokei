import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ClientMessage, ServerMessage } from '@mokei/context-protocol'
import type { HostEvents } from '@mokei/host-protocol'
import { EventEmitter } from '@sozai/event'
import { expect, test, vi } from 'vitest'

import { createClient, type HostClient } from '../src/daemon.js'
import { serveHostDaemon } from '../src/daemon-server.js'
import { ProxyHost } from '../src/proxy.js'

test('writes MCP traffic before the daemon channel finishes', async () => {
  const sent: Array<ClientMessage> = []
  let rejectChannel!: (reason: Error) => void
  let incoming!: ReadableStreamDefaultController<ServerMessage>
  const result = new Promise<void>((_, reject) => {
    rejectChannel = reject
  })
  void result.catch(() => {})
  const channel = Object.assign(result, {
    readable: new ReadableStream<ServerMessage>({
      start: (controller) => {
        incoming = controller
      },
    }),
    writable: new WritableStream<ClientMessage>({
      write: (message) => {
        sent.push(message)
      },
    }),
    close: () => {},
  })
  const proxy = new ProxyHost({
    client: { createChannel: () => channel, dispose: async () => {} } as unknown as HostClient,
  })
  const client = await proxy.spawn({ key: 'echo', command: 'echo-server' })
  const request = client.listTools().catch(() => {})
  try {
    await vi.waitFor(
      () => {
        expect(sent).toContainEqual(expect.objectContaining({ method: 'server/discover' }))
      },
      { timeout: 1000 },
    )
  } finally {
    const reason = new Error('Fixture closed')
    rejectChannel(reason)
    incoming.error(reason)
    await request
    await proxy.dispose()
  }
})

test('distinguishes a missing command from a server exiting during setup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mokei-proxy-'))
  const socketPath = join(directory, 'daemon.sock')
  try {
    const daemon = await serveHostDaemon({
      socketPath,
      pidPath: join(directory, 'daemon.pid'),
      events: new EventEmitter<HostEvents>(),
      handleSignals: false,
    })
    try {
      const proxy = new ProxyHost({ client: await createClient(socketPath) })
      try {
        const channel = proxy.client.createChannel('spawn', {
          param: {
            command: 'mokei-no-such-command',
            args: ['--token=secret'],
            env: { TOKEN: 'hidden' },
          },
        })
        await expect(channel).rejects.toMatchObject({
          code: 'MK08',
          data: { reason: 'CONTEXT_SPAWN_FAILED' },
          message: 'Could not start command: mokei-no-such-command',
        })
        const error = await channel.catch((cause: Error) => cause)
        expect(JSON.stringify(error)).not.toMatch(/secret|hidden/)
        expect((await proxy.client.request('info')).activeContexts).toEqual({})
        const missing = await proxy.spawn({ key: 'missing', command: 'mokei-no-such-command' })
        await expect(missing.initialize()).rejects.toMatchObject({
          code: 'MK08',
          data: { reason: 'CONTEXT_SPAWN_FAILED' },
          message: 'Could not start command: mokei-no-such-command',
        })
        const exits = await proxy.spawn({
          key: 'exits',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        })
        await expect(exits.initialize()).rejects.toMatchObject({ name: 'TransportClosedError' })
      } finally {
        await proxy.dispose()
      }
    } finally {
      await daemon.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
