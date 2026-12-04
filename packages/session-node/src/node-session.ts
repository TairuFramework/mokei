import type { ProtocolVersion } from '@mokei/context-protocol'
import type { ContextTool, EnableToolsArg, HostedContext } from '@mokei/host'
import { type LocalReconnectOptions, NodeContextHost } from '@mokei/host-node'
import type { ProviderTypes } from '@mokei/model-provider'
import { Session, type SessionParams } from '@mokei/session'
import { raceSignal } from '@sozai/async'

export type AddContextParams = {
  key: string
  command: string
  args?: Array<string>
  env?: Record<string, string>
  signal?: AbortSignal
  enableTools?: EnableToolsArg
  elicit?: false
  reconnect?: boolean | LocalReconnectOptions
  protocolVersion?: ProtocolVersion | 'auto'
}

export type NodeSessionParams<T extends ProviderTypes = ProviderTypes> = Omit<
  SessionParams<T>,
  'contextHost'
> & {
  contextHost?: NodeContextHost
}

export class NodeSession<T extends ProviderTypes = ProviderTypes> extends Session<T> {
  constructor(params: NodeSessionParams<T> = {}) {
    const { contextHost, elicit, tasks, ...sessionParams } = params
    if (contextHost && (elicit != null || tasks != null)) {
      throw new Error('Cannot provide both contextHost and elicit or tasks')
    }
    super({
      ...sessionParams,
      contextHost: contextHost ?? new NodeContextHost({ elicit, tasks, tracing: params.tracing }),
    })
  }

  override get contextHost(): NodeContextHost {
    return super.contextHost as NodeContextHost
  }

  async #removeIfOurs(key: string, registration: HostedContext): Promise<void> {
    let stillOurs = false
    try {
      stillOurs = this.contextHost.getContext(key) === registration
    } catch {}
    if (stillOurs) {
      await this.contextHost.remove(key).catch(() => {})
    }
  }

  addContext(params: AddContextParams): Promise<Array<ContextTool>> {
    const { key, command, args, env, enableTools, protocolVersion, elicit, reconnect } = params
    let registration: HostedContext | undefined
    const registrationPromise = this.contextHost
      .addLocalContext({
        key,
        command,
        args,
        env,
        protocolVersion,
        elicit,
        reconnect,
      })
      .then((client) => {
        const registered = this.contextHost.getContext(key)
        return registered.client === client ? registered : undefined
      })
    const setupPromise = (async () => {
      registration = await registrationPromise
      try {
        const tools = await this.contextHost.setup({ key, enableTools, signal: params.signal })
        this.events.emit('context-added', { key, tools })
        return tools
      } catch (error) {
        if (registration != null) {
          await this.#removeIfOurs(key, registration)
        }
        throw error
      }
    })()

    if (!params.signal) {
      return setupPromise
    }
    return raceSignal(setupPromise, params.signal).catch(async (error) => {
      const owned = await registrationPromise.catch(() => undefined)
      if (owned != null) {
        await this.#removeIfOurs(key, owned)
      }
      throw error
    })
  }
}
