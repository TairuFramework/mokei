import { NodeStreamsTransport } from '@enkaku/node-streams'
import {
  type ClientTransport,
  type ContextClient,
  type ContextTypes,
  type ElicitHandler,
  type UnknownContextTypes,
  UnsupportedProtocolVersionError,
} from '@mokei/context-client'
import type { ProtocolVersion } from '@mokei/context-protocol'
import { isSupportedProtocolVersion } from '@mokei/context-protocol'
import {
  type ContextFactory,
  ContextHost,
  type CreateHostedContextParams,
  createHostedContext,
  type HostedContext,
  ReconnectDeclinedError,
  type ReconnectOptions,
} from '@mokei/host'

import { isSubprocessExit, type SpawnContextServerParams, spawnContextServer } from './spawn.js'

const DEFAULT_MAX_BUFFER_SIZE = 8 * 1024 * 1024

const DEFAULT_KILL_TIMEOUT = 5000

export type SpawnHostedContextParams = SpawnContextServerParams & {
  onExit?: (error: Error | null) => void
  onStreamError?: (error: Error) => void
  maxBufferSize?: number
  maxMessageSize?: number
  killTimeout?: number
  protocolVersion?: ProtocolVersion | 'auto'
  elicit?: ElicitHandler
  tasks?: boolean
  extensions?: CreateHostedContextParams['extensions']
}

export async function spawnHostedContext<T extends ContextTypes = UnknownContextTypes>(
  params: SpawnHostedContextParams,
): Promise<HostedContext<T>> {
  const {
    onExit,
    onStreamError,
    maxBufferSize,
    maxMessageSize,
    killTimeout,
    protocolVersion,
    elicit,
    tasks,
    extensions,
    ...spawnParams
  } = params
  if (
    protocolVersion != null &&
    protocolVersion !== 'auto' &&
    !isSupportedProtocolVersion(protocolVersion)
  ) {
    throw new UnsupportedProtocolVersionError({ received: protocolVersion })
  }
  const { childProcess, streams, subprocess } = await spawnContextServer(spawnParams)
  if (onExit != null) {
    subprocess.then(
      () => onExit(null),
      (error) => onExit(error as Error),
    )
  }
  const transport = new NodeStreamsTransport({
    streams,
    maxBufferSize: maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE,
    maxMessageSize,
    onInvalidJSON: (value, controller) => {
      controller.error(new Error(`Invalid JSON on context stdout: ${value.slice(0, 200)}`))
    },
  })
  transport.events.on('readFailed', ({ error }) => {
    onStreamError?.(error)
  })
  return createHostedContext({
    transport: transport as ClientTransport,
    protocolVersion,
    elicit,
    tasks,
    extensions,
    dispose: async () => {
      if (childProcess.exitCode != null || childProcess.signalCode != null) {
        return
      }
      await new Promise<void>((resolve) => {
        let killTimer: ReturnType<typeof setTimeout>
        childProcess.once('exit', () => {
          clearTimeout(killTimer)
          resolve()
        })
        childProcess.kill('SIGTERM')
        killTimer = setTimeout(() => {
          childProcess.kill('SIGKILL')
        }, killTimeout ?? DEFAULT_KILL_TIMEOUT)
      })
    },
  })
}

export type RespawnContextServer = (
  previous: SpawnContextServerParams,
) => SpawnContextServerParams | false | Promise<SpawnContextServerParams | false>

export type LocalReconnectOptions = ReconnectOptions & {
  respawn?: RespawnContextServer
}

export type AddLocalContextParams = SpawnContextServerParams & {
  key: string
  elicit?: false
  maxBufferSize?: number
  maxMessageSize?: number
  protocolVersion?: ProtocolVersion | 'auto'
  reconnect?: boolean | LocalReconnectOptions
}

type CreateReconnectParams<T extends ContextTypes> = {
  key: string
  registration: HostedContext
  reconnect: true | LocalReconnectOptions
  initial: SpawnContextServerParams
  spawn: (params: SpawnContextServerParams) => Promise<HostedContext<T>>
}

export class NodeContextHost extends ContextHost {
  #pendingKeys = new Set<string>()

  #isRegistration(key: string, registration: HostedContext): boolean {
    return this.hasContext({ key }) && this.getContext(key) === registration
  }

  async addLocalContext<T extends ContextTypes = UnknownContextTypes>(
    params: AddLocalContextParams,
  ): Promise<ContextClient<T>> {
    const {
      key,
      elicit,
      reconnect,
      maxBufferSize,
      maxMessageSize,
      protocolVersion,
      ...spawnParams
    } = params
    if (this.hasContext({ key }) || this.#pendingKeys.has(key)) {
      throw new Error(`Context ${key} already exists`)
    }
    this.#pendingKeys.add(key)

    let registration: HostedContext | undefined
    const elicitHandler = this.createElicitHandler({ key, elicit })

    const spawn = async (params: SpawnContextServerParams): Promise<HostedContext<T>> => {
      let client: ContextClient<T> | undefined
      const isCurrent = () => {
        if (client == null || registration == null || !this.#isRegistration(key, registration)) {
          return false
        }
        return registration.client === (client as unknown as ContextClient)
      }
      let framingError: Error | null = null
      const context = await spawnHostedContext<T>({
        ...params,
        maxBufferSize,
        maxMessageSize,
        protocolVersion,
        tasks: this.tasksEnabled,
        elicit: elicitHandler,
        onStreamError: (error) => {
          if (client == null || !isCurrent()) {
            return
          }
          framingError = error
          if (this.isReconnectArmed(key)) {
            this.reportLoss(key, client as unknown as ContextClient, error)
            return
          }
          this.events.fire('context:failed', { key, error })
          void this.remove(key, 'lost').catch(() => {})
        },
        onExit: (error) => {
          if (framingError != null || client == null || !isCurrent()) {
            return
          }
          if (this.isReconnectArmed(key)) {
            this.reportLoss(
              key,
              client as unknown as ContextClient,
              error ?? new Error(`Context ${key} server exited`),
            )
            return
          }
          if (error != null && !isSubprocessExit(error)) {
            this.events.fire('context:failed', { key, error })
          }
          void this.remove(key, 'lost').catch(() => {})
        },
      })
      client = context.client
      return context
    }

    try {
      const context = await spawn(spawnParams)
      registration = context as unknown as HostedContext
      try {
        this.registerHostedContext({
          key,
          context: registration,
          transport: 'stdio',
          reconnect:
            reconnect == null || reconnect === false
              ? undefined
              : this.#createReconnect({
                  key,
                  registration,
                  reconnect,
                  initial: spawnParams,
                  spawn,
                }),
        })
      } catch (error) {
        await context.disposer.dispose()
        throw error
      }
      this.events.fire('context:added', { key })
      return context.client
    } finally {
      this.#pendingKeys.delete(key)
    }
  }

  #createReconnect<T extends ContextTypes>({
    key,
    registration,
    reconnect,
    initial,
    spawn,
  }: CreateReconnectParams<T>): { options: ReconnectOptions; factory: ContextFactory } {
    const { respawn, ...options } = reconnect === true ? {} : reconnect
    let previous = initial
    let decision: {
      lost: ContextClient
      params: Promise<SpawnContextServerParams | false>
    } | null = null

    const paramsFor = (lost: ContextClient): Promise<SpawnContextServerParams | false> => {
      if (decision?.lost !== lost) {
        const params =
          respawn == null
            ? Promise.resolve(previous)
            : Promise.resolve()
                .then(() => respawn(previous))
                .then((next) => {
                  if (next !== false) previous = next
                  return next
                })
        decision = { lost, params }
      }
      return decision.params
    }

    const factory: ContextFactory = async () => {
      const lost = registration.client
      const params = await paramsFor(lost)
      if (params === false) {
        throw new ReconnectDeclinedError({ message: 'respawn declined' })
      }
      if (!this.#isRegistration(key, registration) || registration.client !== lost) {
        throw new Error(`Context ${key} was removed during reconnect`)
      }
      const { client, disposer } = await spawn(params)
      return { client: client as unknown as ContextClient, disposer }
    }

    return { options, factory }
  }
}
