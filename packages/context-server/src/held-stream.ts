import type {
  ProtocolDefinition,
  RequestID,
  Response,
  ServerMessage,
  ServerNotification,
  ServerResult,
} from '@mokei/context-protocol'
import { META_SUBSCRIPTION_ID } from '@mokei/context-protocol'
import { type HeldResponse, type RPCError, toRPCError } from '@mokei/context-rpc'
import { defer, onAbort } from '@sozai/async'

import {
  DEFAULT_MAX_PENDING_FRAMES,
  type SubscriptionSink,
  SubscriptionWriter,
} from './subscriptions.js'

/** @internal */
export function decorateStreamFrame(
  protocol: ProtocolDefinition,
  id: RequestID,
  notification: ServerNotification,
): ServerNotification {
  const decorated = protocol.decorateNotification(notification.params ?? {}) as Record<
    string,
    unknown
  >
  return {
    ...notification,
    params: {
      ...decorated,
      _meta: {
        ...(decorated._meta as Record<string, unknown> | undefined),
        [META_SUBSCRIPTION_ID]: id,
      },
    },
  } as ServerNotification
}

/** @internal */
export type HoldResponse = (params: {
  terminal: Promise<ServerResult>
  beforeTerminal?: () => Promise<void>
}) => HeldResponse<ServerResult>

/** @internal */
export type HeldStreamParams = {
  id: RequestID
  protocol: ProtocolDefinition
  write: (message: ServerMessage) => Promise<void>
  holdResponse: HoldResponse
  maxPendingFrames?: number
  onFailure: (error: Error) => void
  onSinkClose?: (reason?: Error) => void
  onTeardown?: (reason: Error) => void
}

/** @internal */
export class HeldStream {
  #terminal = defer<ServerResult>()
  #held: HeldResponse<ServerResult> | undefined
  #holdResponse: HoldResponse
  #writer: SubscriptionWriter
  #delivered = false
  #onTeardown?: (reason: Error) => void

  constructor(params: HeldStreamParams) {
    this.#terminal.promise.catch(() => {})
    this.#holdResponse = params.holdResponse
    this.#onTeardown = params.onTeardown
    const { id, protocol, write } = params
    const sink: SubscriptionSink = {
      writeNotification: async (notification) => {
        await write(decorateStreamFrame(protocol, id, notification) as ServerMessage)
        this.#delivered = true
      },
      close: (reason) => params.onSinkClose?.(reason),
    }
    this.#writer = new SubscriptionWriter({
      sink,
      maxPendingFrames: params.maxPendingFrames,
      onFailure: params.onFailure,
    })
  }

  get delivered(): boolean {
    return this.#delivered
  }

  enqueue(notification: ServerNotification): Promise<void> {
    return this.#writer.enqueue(notification)
  }

  flush(): Promise<void> {
    return this.#writer.flush()
  }

  abort(reason: Error): void {
    this.#writer.abort(reason)
  }

  hold(): HeldResponse<ServerResult> {
    this.#held ??= this.#holdResponse({
      terminal: this.#terminal.promise,
      beforeTerminal: () => this.#writer.flush(),
    })
    return this.#held
  }

  resolve(result: ServerResult): void {
    this.#terminal.resolve(result)
  }

  async complete(result: ServerResult): Promise<void> {
    this.#terminal.resolve(result)
    await this.#held?.written.promise
  }

  teardown(reason: Error): void {
    this.#onTeardown?.(reason)
    if (this.#held != null) {
      this.#terminal.reject(reason)
    }
  }

  bindSignal(
    signal: AbortSignal,
    handler: (reason: Error) => void = (r) => this.teardown(r),
  ): void {
    onAbort(signal, () => handler(signal.reason as Error))
  }
}

/** @internal */
export type ExtensionStreamOptions = {
  result?: Record<string, unknown>
  maxPendingFrames?: number
}

/** @internal */
export type ExtensionStream = {
  writable: WritableStream<ServerNotification>
  response: HeldResponse<ServerResult>
}

/** @internal */
export type OpenExtensionStreamParams = Omit<
  HeldStreamParams,
  'maxPendingFrames' | 'onFailure' | 'onTeardown'
> & {
  method: string
  signal: AbortSignal
  writeResponse: (response: Response) => Promise<void>
  wrapResult: (body: Record<string, unknown>) => ServerResult
  register: (end: () => Promise<void>) => () => void
  options?: ExtensionStreamOptions
}

/** @internal */
export type OpenedExtensionStream = {
  stream: ExtensionStream
  returned(result: unknown): unknown
  discard(cause: unknown): void
}

function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason ?? 'Stream aborted'))
}

/** @internal */
export function openExtensionStream(params: OpenExtensionStreamParams): OpenedExtensionStream {
  const { id, signal } = params
  let controller!: WritableStreamDefaultController
  let ended = false
  let handlerReturned = false
  let earlyFailure: RPCError | undefined
  let unregister = (): void => {}

  const held = new HeldStream({ ...params, onFailure: (error) => fail(error) })
  const response = held.hold()

  function claim(): boolean {
    if (ended) return false
    ended = true
    unregister()
    return true
  }

  function stop(reason: Error): void {
    controller.error(reason)
    held.abort(reason)
    held.teardown(reason)
  }

  function fail(reason: unknown): void {
    if (!claim()) return
    const error = toError(reason)
    if (!held.delivered && !signal.aborted) {
      const rpcError = toRPCError(reason, 'Stream aborted')
      if (handlerReturned) {
        void params.writeResponse(rpcError.toResponse(id))
      } else {
        earlyFailure = rpcError
      }
    }
    stop(error)
    if (held.delivered) params.onSinkClose?.(error)
  }

  const terminal = (): ServerResult => params.wrapResult(params.options?.result ?? {})

  const writable = new WritableStream<ServerNotification>(
    {
      start(c) {
        controller = c
      },
      write(notification) {
        return held.enqueue(notification)
      },
      close() {
        if (!claim()) return
        held.resolve(terminal())
      },
      async abort(reason) {
        held.abort(toError(reason))
        await held.flush()
        fail(reason)
      },
    },
    new CountQueuingStrategy({
      highWaterMark: params.options?.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES,
    }),
  )

  unregister = params.register(async () => {
    if (!claim()) return
    controller.error(new Error(`Stream ${params.method} ended by the server`))
    await held.complete(terminal())
  })
  held.bindSignal(signal, (reason) => fail(reason))

  return {
    stream: { writable, response },
    returned(result) {
      handlerReturned = true
      if (earlyFailure != null) throw earlyFailure
      if (result !== response && claim()) {
        stop(new Error(`Stream ${params.method} not returned by its handler`))
      }
      return result
    },
    discard(cause) {
      if (claim()) stop(toError(cause))
    },
  }
}
