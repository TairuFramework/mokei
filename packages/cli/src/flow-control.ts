import { createRemoteFlowControl, type FlowControl } from '@mokei/flow-client'
import { createClient, type HostClient } from '@mokei/host-node'

import { ensureMokeiDaemon } from './daemon.js'

export type FlowControlConnection = {
  control: FlowControl
  client: HostClient
  dispose: () => Promise<void>
}

export async function connectFlowControl(options: {
  socketPath?: string
  autoStart: boolean
}): Promise<FlowControlConnection> {
  const client = options.autoStart
    ? await ensureMokeiDaemon({ socketPath: options.socketPath })
    : await createClient(options.socketPath)
  return {
    control: createRemoteFlowControl(client),
    client,
    dispose: async () => {
      await client.dispose()
    },
  }
}
