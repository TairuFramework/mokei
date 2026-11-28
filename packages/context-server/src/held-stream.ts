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
 * Stamps a frame sent on the held exchange of request `id`: this revision's notification
 * decoration, plus `_meta[subscriptionId]` set to `id` so the client routes the frame back to that
 * exchange.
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
  /** The id of the request whose response is held. */
  id: RequestID
  protocol: ProtocolDefinition
  /** The serving server's raw write path. */
  write: (message: ServerMessage) => Promise<void>
  /** The serving server's `_holdResponse`. */
  holdResponse: HoldResponse
  /** @default DEFAULT_MAX_PENDING_FRAMES */
  maxPendingFrames?: number
  /** The writer stopped itself: backpressure, or a write to the transport rejected. */
  onFailure: (error: Error) => void
  /** Called on writer failure only, after `onFailure`. */
  onSinkClose?: (reason?: Error) => void
  /** Runs first on abrupt {@link HeldStream.teardown}, e.g. to unregister from a hub. */
  onTeardown?: (reason: Error) => void
}

/**
 * The building block of a held exchange, shared by `subscriptions/listen` and the extension
 * `request.stream()` hook: frames decorated with `subscriptionId` and delivered in order through
 * a bounded {@link SubscriptionWriter}, and a held response whose terminal is written after the
 * writer drains (graceful) or never (abrupt teardown).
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
    // Suppresses an unhandled rejection in the window before `#holdRequest` attaches its own
    // handler (a failure between `hold()` and the handler's return). Both fire; `#holdRequest`'s
    // is the one that cleans up.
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

  /** Whether at least one frame has been written to the transport. */
  get delivered(): boolean {
    return this.#delivered
  }

  /** Queues a frame; see {@link SubscriptionWriter.enqueue}. */
  enqueue(notification: ServerNotification): Promise<void> {
    return this.#writer.enqueue(notification)
  }

  /** Resolves once every frame accepted so far has settled. */
  flush(): Promise<void> {
    return this.#writer.flush()
  }

  /** Stops accepting frames; see {@link SubscriptionWriter.abort}. */
  abort(reason: Error): void {
    this.#writer.abort(reason)
  }

  /**
   * Creates the held response (once): its terminal is written only after the writer drains.
   * {@link teardown} rejects the terminal only once this has been called.
   */
  hold(): HeldResponse<ServerResult> {
    this.#held ??= this.#holdResponse({
      terminal: this.#terminal.promise,
      beforeTerminal: () => this.#writer.flush(),
    })
    return this.#held
  }

  /** Graceful end without waiting for the write: resolves the terminal with `result`. */
  resolve(result: ServerResult): void {
    this.#terminal.resolve(result)
  }

  /** Graceful end: resolves the terminal with `result`, then awaits its write. */
  async complete(result: ServerResult): Promise<void> {
    this.#terminal.resolve(result)
    await this.#held?.written.promise
  }

  /**
   * Abrupt end: no terminal is written. Runs `onTeardown`, then rejects the terminal once the
   * response is held -- before that, the caller's own error path answers the request, and
   * rejecting an unheld terminal would strand it.
   */
  teardown(reason: Error): void {
    this.#onTeardown?.(reason)
    if (this.#held != null) {
      this.#terminal.reject(reason)
    }
  }

  /**
   * Routes a request abort (a client cancel, or `dispose`'s `abortAll`) to {@link teardown},
   * including one that already fired: `{ once: true }` only arms for future dispatches.
   */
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
  /**
   * High-water mark of the writable, in frames: `writer.ready` waits and `desiredSize` drops
   * below zero once this many are undelivered. Producers await `writer.ready`.
   *
   * @default DEFAULT_MAX_PENDING_FRAMES
   */
  maxPendingFrames?: number
}

/**
 * A held extension response: notifications written on `writable` are sent on the request's
 * exchange in order; the handler returns `response` in place of a result body.
 *
 * - `close()` flushes, then writes the terminal result.
 * - `abort(reason)` answers with `reason` (an `RPCError`, else `INTERNAL_ERROR`) while no frame has
 *   been written; after the first frame it tears down abruptly, writing no terminal.
 * - A client cancel errors the writable and aborts the handler's `signal`.
 * - Backpressure is the writable's: each write resolves once its frame is delivered, and
 *   `writer.ready` waits while `maxPendingFrames` frames are undelivered.
 * - A graceful server dispose errors the writable, lets the frame in flight finish, then writes the
 *   terminal; frames still queued in the writable are dropped.
 *
 * @internal
 */
export type ExtensionStream = {
  writable: WritableStream<ServerNotification>
  response: HeldResponse<ServerResult>
}

/**
 * Unlike a bare {@link HeldStream}, `onSinkClose` is also called when the stream ends abruptly
 * after its first frame, so the end of a borrowed exchange never waits on the client.
 *
 * @internal
 */
export type OpenExtensionStreamParams = Omit<
  HeldStreamParams,
  'maxPendingFrames' | 'onFailure' | 'onTeardown'
> & {
  method: string
  /** The handler's request signal. */
  signal: AbortSignal
  /**
   * The serving server's tracked response write, for an error answered after the handler
   * returned: a graceful dispose waits for it like any other response write.
   */
  writeResponse: (response: Response) => Promise<void>
  /** Wraps a terminal body like a core result. */
  wrapResult: (body: Record<string, unknown>) => ServerResult
  /** Registers the graceful end with the server; returns the unregistration. */
  register: (end: () => Promise<void>) => () => void
  options?: ExtensionStreamOptions
}

/**
 * An extension stream as the dispatch sees it.
 *
 * @internal
 */
export type OpenedExtensionStream = {
  stream: ExtensionStream
  /** Settles the handler's return value: throws a failure that came before it, else passes it on. */
  returned(result: unknown): unknown
  /** The handler threw: tears down silently, its error answers the request. */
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
  // Assigned synchronously by the WritableStream constructor's `start`.
  let controller!: WritableStreamDefaultController
  // Claimed by the first terminal path: graceful end, failure, cancel or discard.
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

  // Abort, writer failure or client cancel. Before the first frame, answers with `reason`; a
  // client cancel answers nothing.
  function fail(reason: unknown): void {
    if (!claim()) return
    const error = toError(reason)
    if (!held.delivered && !signal.aborted) {
      const rpcError = toRPCError(reason, 'Stream aborted')
      if (handlerReturned) {
        // Started before `stop` settles the held request, so a dispose flushing it sees this write.
        void params.writeResponse(rpcError.toResponse(id))
      } else {
        earlyFailure = rpcError
      }
    }
    stop(error)
    // After a frame nothing more is written, so nothing else would end a borrowed exchange (an
    // HTTP POST's response). Before it, the error response written above ends it instead.
    // On a writer failure this is the first of two calls: the writer then closes its sink, which
    // calls `onSinkClose` again (and, before a first frame, is the only call). This one is still
    // needed, as an abort or a cancel never closes the sink. Calling it twice is harmless: ending a
    // borrowed exchange disposes its server, which is idempotent.
    if (held.delivered) params.onSinkClose?.(error)
  }

  const terminal = (): ServerResult => params.wrapResult(params.options?.result ?? {})

  const writable = new WritableStream<ServerNotification>(
    {
      start(c) {
        controller = c
      },
      // Resolves on delivery, so the writable's own queue holds the backlog: `ready` and
      // `desiredSize` reflect it against `maxPendingFrames`, and the writer below never holds more
      // than the frame in flight. Unlike `subscriptions/listen`, a full queue never fails the stream.
      write(notification) {
        return held.enqueue(notification)
      },
      close() {
        if (!claim()) return
        // `beforeTerminal` drains the writer before the terminal is written.
        held.resolve(terminal())
      },
      async abort(reason) {
        held.abort(toError(reason))
        // A frame already in flight cannot be un-sent: wait for it, so it decides the answer.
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
