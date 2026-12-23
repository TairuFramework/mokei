import { Transport } from '@enkaku/transport'
import type {
  ClientTransport,
  ContextClient,
  ContextTypes,
  UnknownContextTypes,
} from '@mokei/context-client'
import type { ProtocolVersion, ServerMessage } from '@mokei/context-protocol'
import type { HostElicitHandler } from '@mokei/host'
import { HostErrors } from '@mokei/host-protocol'

import { type DaemonOptions, type HostClient, runDaemon } from './daemon.js'
import { NodeContextHost } from './node-host.js'
import { filterEnv } from './utils.js'

export type ProxySpawnParams = {
  key: string
  elicit?: false
  command: string
  args?: Array<string>
  env?: Record<string, string | null | undefined>
  protocolVersion?: ProtocolVersion | 'auto'
}

export type ProxyHostParams = { client: HostClient; elicit?: HostElicitHandler | true }

export class ProxyHost extends NodeContextHost {
  static async forDaemon(
    options?: DaemonOptions & { elicit?: HostElicitHandler | true },
  ): Promise<ProxyHost> {
    const { elicit, ...daemonOptions } = options ?? {}
    const client = await runDaemon(daemonOptions)
    return new ProxyHost({ client, elicit })
  }

  #client: HostClient

  constructor(params: ProxyHostParams) {
    super({ dispose: () => params.client.dispose(), elicit: params.elicit })
    this.#client = params.client
  }

  get client(): HostClient {
    return this.#client
  }

  async spawn<T extends ContextTypes = UnknownContextTypes>(
    params: ProxySpawnParams,
  ): Promise<ContextClient<T>> {
    const { key, env, protocolVersion, elicit, ...spawnParam } = params
    if (this.hasContext({ key })) {
      throw new Error(`Context ${key} already exists`)
    }

    const channel = this.#client.createChannel('spawn', {
      param: { ...spawnParam, env: env == null ? undefined : filterEnv(env) },
    })
    const failures = new TransformStream<ServerMessage, ServerMessage>({
      start: (controller) => {
        void Promise.resolve(channel).catch((error: unknown) => {
          if (HostErrors.isDirect(error, 'CONTEXT_SPAWN_FAILED')) controller.error(error)
        })
      },
    })
    const transport = new Transport({
      stream: { readable: channel.readable.pipeThrough(failures), writable: channel.writable },
    }) as ClientTransport

    return this.createContext({
      key,
      transport,
      protocolVersion,
      elicit,
      dispose: () => {
        channel.close()
      },
    })
  }
}
