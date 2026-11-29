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
import { defer } from '@sozai/async'

import type { ExtensionHandlerRequest } from './extension.js'
import {
  DEFAULT_MAX_PENDING_FRAMES,
  type SubscriptionSink,
  SubscriptionWriter,
} from './subscriptions.js'

/**
 * Stamps a frame with the revision's decoration plus `_meta[subscriptionId]` = request `id`.
 *
 * @internal
 */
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
  /** @default DEFAULT_MAX_PENDING_FRAMES */
  maxPendingFrames?: number
  /** The writer stopped itself (backpressure or transport write rejected). */
  onFailure: (error: Error) => void
  /** Writer failure only, after `onFailure`. */
  onSinkClose?: (reason?: Error) => void
  /** Runs first on abrupt {@link HeldStream.teardown}. */
  onTeardown?: (reason: Error) => void
}

/**
 * Held exchange shared by `subscriptions/listen` and extension `request.stream()`: ordered frames
 * through a bounded {@link SubscriptionWriter}, terminal written after drain or never (teardown).
 *
 * @internal
 */
export class HeldStream {
  #terminal = defer<ServerResult>()
  #held: HeldResponse<ServerResult> | undefined
  #holdResponse: HoldResponse
  #writer: SubscriptionWriter
  #delivered = false
  #onTeardown?: (reason: Error) => void

  constructor(params: HeldStreamParams) {
    // Avoids an unhandled rejection before `#holdRequest` attaches its own (cleaning) handler.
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

  /** Whether a frame has been written to the transport. */
  get delivered(): boolean {
    return this.#delivered
  }

  /** Queues a frame; see {@link SubscriptionWriter.enqueue}. */
  enqueue(notification: ServerNotification): Promise<void> {
    return this.#writer.enqueue(notification)
  }

  flush(): Promise<void> {
    return this.#writer.flush()
  }

  /** See {@link SubscriptionWriter.abort}. */
  abort(reason: Error): void {
    this.#writer.abort(reason)
  }

  /** Creates the held response (once); its terminal is written after the writer drains. */
  hold(): HeldResponse<ServerResult> {
    this.#held ??= this.#holdResponse({
      terminal: this.#terminal.promise,
      beforeTerminal: () => this.#writer.flush(),
    })
    return this.#held
  }

  /** Graceful end without awaiting the terminal write. */
  resolve(result: ServerResult): void {
    this.#terminal.resolve(result)
  }

  /** Graceful end, awaiting the terminal write. */
  async complete(result: ServerResult): Promise<void> {
    this.#terminal.resolve(result)
    await this.#held?.written.promise
  }

  /**
   * Abrupt end, no terminal. Rejects the terminal only once held: before that the caller's error
   * path answers the request, and rejecting an unheld terminal would strand it.
   */
  teardown(reason: Error): void {
    this.#onTeardown?.(reason)
    if (this.#held != null) {
      this.#terminal.reject(reason)
    }
  }

  /** Routes request abort to {@link teardown}, including one already fired. */
  bindSignal(
    signal: AbortSignal,
    onAbort: (reason: Error) => void = (r) => this.teardown(r),
  ): void {
    signal.addEventListener('abort', () => onAbort(signal.reason as Error), { once: true })
    if (signal.aborted) {
      onAbort(signal.reason as Error)
    }
  }
}

/**
 * Options of `stream()` on an {@link ExtensionHandlerRequest}.
 *
 * @internal
 */
export type ExtensionStreamOptions = {
  /** Terminal result body written on close, wrapped like any core result. @default {} */
  result?: Record<string, unknown>
  /** Writable high-water mark in frames. @default DEFAULT_MAX_PENDING_FRAMES */
  maxPendingFrames?: number
}

/**
 * A held extension response: frames written on `writable` go out in order; the handler returns
 * `response` in place of a result body.
 *
 * - `close()` flushes, then writes the terminal result.
 * - `abort(reason)` answers with `reason` before the first frame; after it, tears down, no
 *   terminal.
 * - A client cancel errors the writable and aborts `signal`.
 * - A graceful dispose errors the writable, finishes the in-flight frame, writes the terminal.
 *
 * @internal
 */
export type ExtensionStream = {
  writable: WritableStream<ServerNotification>
  response: HeldResponse<ServerResult>
}

/**
 * Unlike a bare {@link HeldStream}, `onSinkClose` also fires on abrupt end after the first frame,
 * so a borrowed exchange never waits on the client.
 *
 * @internal
 */
export type OpenExtensionStreamParams = Omit<
  HeldStreamParams,
  'maxPendingFrames' | 'onFailure' | 'onTeardown'
> & {
  method: string
  signal: AbortSignal
  /** Tracked response write, so a graceful dispose waits for an error answered after return. */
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

/**
 * Opens the held stream behind `request.stream()`.
 *
 * @internal
 */
export function openExtensionStream(params: OpenExtensionStreamParams): OpenedExtensionStream {
  const { id, signal } = params
  let controller!: WritableStreamDefaultController
  // Claimed by the first terminal path (end, failure, cancel, discard).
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

  // Before the first frame answers with `reason`; a client cancel answers nothing.
  function fail(reason: unknown): void {
    if (!claim()) return
    const error = toError(reason)
    if (!held.delivered && !signal.aborted) {
      const rpcError = toRPCError(reason, 'Stream aborted')
      if (handlerReturned) {
        // Must start before `stop` settles the held request so a dispose sees this write.
        void params.writeResponse(rpcError.toResponse(id))
      } else {
        earlyFailure = rpcError
      }
    }
    stop(error)
    // After a frame nothing else ends a borrowed exchange (an HTTP POST's response). On writer
    // failure the sink close calls this again; harmless (dispose is idempotent), and needed since
    // abort/cancel never close the sink.
    if (held.delivered) params.onSinkClose?.(error)
  }

  const terminal = (): ServerResult => params.wrapResult(params.options?.result ?? {})

  const writable = new WritableStream<ServerNotification>(
    {
      start(c) {
        controller = c
      },
      // Resolves on delivery, so the writable's queue holds the backlog (backpressure via `ready`);
      // unlike `subscriptions/listen`, a full queue never fails the stream.
      write(notification) {
        return held.enqueue(notification)
      },
      close() {
        if (!claim()) return
        held.resolve(terminal())
      },
      async abort(reason) {
        held.abort(toError(reason))
        // An in-flight frame cannot be un-sent: wait so it decides the answer.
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
