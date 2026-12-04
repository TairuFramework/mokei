import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

import { createClient } from '../src/daemon.js'

let server: Server | undefined
const connections: Array<Socket> = []
const sockets: Array<string> = []

function tmpSocket(): string {
  const path = join(tmpdir(), `mokei-test-${process.pid}-${sockets.length}.sock`)
  sockets.push(path)
  return path
}

afterEach(async () => {
  for (const socket of connections.splice(0)) {
    socket.destroy()
  }
  if (server != null) {
    await new Promise<void>((resolve) => server?.close(() => resolve()))
    server = undefined
  }
})

function listen(path: string): Promise<Server> {
  return new Promise((resolve) => {
    const s = createServer((socket) => {
      connections.push(socket)
    })
    s.listen(path, () => resolve(s))
  })
}

describe('createClient', () => {
  test('rejects when no daemon is listening', async () => {
    await expect(createClient(tmpSocket())).rejects.toThrow()
  })

  test('connects when a server is listening', async () => {
    const path = tmpSocket()
    server = await listen(path)
    await expect(createClient(path)).resolves.toBeDefined()
  })
})
