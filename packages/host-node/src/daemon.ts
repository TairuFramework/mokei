import { fileURLToPath } from 'node:url'
import type { Client } from '@enkaku/client'
import type { Protocol } from '@mokei/host-protocol'
import { createDaemonClient, ensureDaemon } from '@tejika/process'

export type HostClient = Client<Protocol>

export type DaemonOptions = {
  socketPath?: string
  entry?: string
}

const DAEMON_ENTRY = fileURLToPath(new URL('./server.js', import.meta.url))

export async function createClient(socketPath?: string): Promise<HostClient> {
  return createDaemonClient<Protocol>({ app: 'mokei', socketPath })
}

export async function runDaemon(options: DaemonOptions = {}): Promise<HostClient> {
  return ensureDaemon<Protocol>({
    app: 'mokei',
    entry: options.entry ?? DAEMON_ENTRY,
    socketPath: options.socketPath,
  })
}
