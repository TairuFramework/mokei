import type { TransportType } from '@enkaku/transport'
import type {
  AnyMessage,
  CancelledNotification,
  Notification,
  ProgressNotification,
  Request,
  RequestID,
  Response,
} from '@mokei/context-protocol'
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  SERVER_SHUTTING_DOWN,
} from '@mokei/context-protocol'
import { type Deferred, Disposer, defer, toPromise } from '@sozai/async'
import { EventEmitter } from '@sozai/event'
import type { Validator } from '@sozai/schema'

import { ContinuationStore } from './continuation.js'
import { errorResponse, RequestTimeoutError, RPCError, TransportClosedError } from './error.js'
import {
  type ExchangeController,
  ExchangeRegistry,
  type StreamFrame,
  type StreamHandlers,
} from './exchange.js'
import { RequestScheduler } from './scheduler.js'

function isRequestID(id: unknown): id is RequestID {
  return typeof id === 'string' || typeof id === 'number'
}

/**
 * Whether `message` is a well-formed JSON-RPC 2.0 request envelope; says nothing about method or
 * params.
 */
function isRequestEnvelope(message: Record<string, unknown>): message is Request {
  const params = message.params
  return (
    message.jsonrpc === '2.0' &&
    typeof message.method === 'string' &&
    isRequestID(message.id) &&
    (params === undefined ||
      (params !== null && typeof params === 'object' && !Array.isArray(params)))
  )
}

/**
 * Bounds `dispose()`'s wait for held responses' graceful terminals; a never-resolving `terminal`
 * must not hang disposal.
 */
const HELD_RESPONSE_FLUSH_DEADLINE_MS = 5000

/**
 * Returned by a handler to defer its JSON-RPC response (SEP-1391 `subscriptions/listen`): the
 * request frees its concurrency slot but keeps its cancel/duplicate-id identity, and the response
 * is written when `terminal` resolves. `beforeTerminal` runs first, to flush final stream state.
 */
export type HeldResponse<Result> = {
  kind: 'held'
  terminal: Promise<Result>
  beforeTerminal?: () => Promise<void>
  /** @internal Settles once the response is written or torn down. */
  written: Deferred<void>
}

/** Narrows a handler's return value to a {@link HeldResponse}. */
export function isHeldResponse(value: unknown): value is HeldResponse<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'held' &&
    (value as { terminal?: unknown }).terminal instanceof Promise
  )
}

type RequestDefinition = {
  Params: unknown | undefined
  Result: unknown | undefined
}

export type RequestOptions = {
  /** Reports the allocated request ID before the request is written. */
  onRequestID?: (id: RequestID) => void
  /** Aborts the request, rejecting its promise and notifying the peer. */
  signal?: AbortSignal
  /** Rejects the request with a RequestTimeoutError after this many ms. */
  timeout?: number
  /**
   * Returns a suspended MRTR result (SEP-2322) instead of driving retries. Consumed by
   * `@mokei/context-client`.
   */
  allowInputRequired?: boolean
  /** Bounds a whole MRTR flow, not one leg like `timeout`. Consumed by `@mokei/context-client`. */
  maxTotalTimeout?: number
  /** Local trace-span attributes, never sent on the wire. Consumed by `@mokei/context-client`. */
  traceAttributes?: Record<string, string>
}

/**
 * A public request method's params plus the transport options driving its exchange; see
 * {@link splitRequestOptions}. No MCP request declares those option names as params.
 */
export type WithRequestOptions<Params> = Params & RequestOptions

/**
 * Splits public params into wire params and local transport options. Every method accepting
 * {@link WithRequestOptions} must split first, or an `AbortSignal`/timeout is serialised as a
 * param.
 */
export function splitRequestOptions<Params>(
  params: WithRequestOptions<Params>,
): [Params, RequestOptions] {
  const { signal, timeout, allowInputRequired, maxTotalTimeout, traceAttributes, ...wireParams } =
    params as WithRequestOptions<Record<string, unknown>>
  return [
    wireParams as Params,
    { signal, timeout, allowInputRequired, maxTotalTimeout, traceAttributes },
  ]
}

export type RPCTypes = {
  Events: Record<string, unknown>
  MessageIn: AnyMessage
  MessageOut: AnyMessage
  HandleNotification: Notification
  HandleRequest: Request
  SendNotifications: Record<string, Notification>
  SendRequests: Record<string, RequestDefinition>
  SendResult: unknown
}

/** Detail carried by a transport's `streamEvents` `closed` event.
 * See {@link StreamEventsTransport}. */
export type StreamClosedEvent = { requestID: RequestID; error?: Error }

/**
 * Optional transport capability: fires `closed` when a per-request stream body ends without a
 * terminal response, so just that exchange settles.
 */
export type StreamEventsTransport = {
  streamEvents: EventEmitter<{ closed: StreamClosedEvent }>
}

export type RPCParams<T extends RPCTypes> = {
  /**
   * Classifies a well-enveloped request that failed `validateMessageIn`: throw an `RPCError` (e.g.
   * `METHOD_NOT_FOUND`) to answer it; return for `INVALID_PARAMS`. Other throws go to `onError` and
   * answer `INVALID_REQUEST`, as without the hook. The request is unvalidated.
   */
  assertMethodServed?: (request: Request) => void
  /**
   * Default request timeout. Unset means unbounded: a blanket default would cut off a long
   * `tools/call`.
   */
  defaultRequestTimeout?: number
  /** Request handlers allowed to run at once (default 100). */
  maxConcurrentRequests?: number
  /** Requests allowed to wait for a slot before further requests are refused (default 1000). */
  maxQueuedRequests?: number
  /**
   * Called for unvalidatable/unroutable inbound frames and failed request handlers; without it they
   * vanish silently.
   */
  onError?: (error: Error) => void
  /**
   * Diverts an inbound notification into an existing stream exchange (`subscriptions/listen`
   * subscriptionId); `null` falls through to normal handling.
   */
  routeStreamNotification?: (
    notification: ProgressNotification | T['HandleNotification'],
  ) => { id: RequestID; frame: StreamFrame } | null
  transport: TransportType<T['MessageIn'], T['MessageOut']> & Partial<StreamEventsTransport>
  validateMessageIn: Validator<T['MessageIn']>
}

/**
 * Message ordering:
 * - notifications and responses are handled in wire order, synchronously in the read loop;
 * - requests *start* in wire order and complete out of order;
 * - a request never delays a notification -- which is what lets `notifications/cancelled`
 *   reach a handler that is still running.
 */
export class ContextRPC<T extends RPCTypes> extends Disposer {
  #closed = false
  #disposing = false
  #defaultRequestTimeout?: number
  #events: EventEmitter<T['Events']>
  #requestID = 0
  #exchanges: ExchangeRegistry = new ExchangeRegistry()
  #continuations: ContinuationStore = new ContinuationStore()
  #scheduler: RequestScheduler
  // Requests whose handler returned a held response, awaiting `terminal`. `settled` resolves once
  // removed (written, rejected or cancelled); `#flushHeldResponses` awaits it on disposal.
  #heldRequests: Map<RequestID, { signal: AbortSignal; settled: Promise<void> }> = new Map()
  // In-flight `#writeResponse` calls, so disposal can await them (else a write racing `#dispose()`,
  // e.g. the SERVER_SHUTTING_DOWN rejection, is cut off). Never rejects: write errors are
  // swallowed.
  #pendingWrites: Set<Promise<void>> = new Set()
  #transport: TransportType<T['MessageIn'], T['MessageOut']> & Partial<StreamEventsTransport>
  #validateMessageIn: Validator<T['MessageIn']>
  #assertMethodServed?: (request: Request) => void
  #onError?: (error: Error) => void
  #routeStreamNotification?: (
    notification: ProgressNotification | T['HandleNotification'],
  ) => { id: RequestID; frame: StreamFrame } | null
  // Unsubscribes from `transport.streamEvents` -- set only when the transport exposes that
  // optional capability, called once from `#close` so the listener never outlives the RPC.
  #unsubscribeStreamEvents?: () => void

  constructor(params: RPCParams<T>) {
    super({ dispose: () => this.#dispose() })
    this.#events = new EventEmitter<T['Events']>()
    this.#scheduler = new RequestScheduler({
      maxConcurrentRequests: params.maxConcurrentRequests,
      maxQueuedRequests: params.maxQueuedRequests,
    })
    this.#defaultRequestTimeout = params.defaultRequestTimeout
    this.#transport = params.transport
    this.#validateMessageIn = params.validateMessageIn
    this.#assertMethodServed = params.assertMethodServed
    this.#onError = params.onError
    this.#routeStreamNotification = params.routeStreamNotification
    if (params.transport.streamEvents != null) {
      this.#unsubscribeStreamEvents = params.transport.streamEvents.on(
        'closed',
        ({ requestID, error }) => {
          this.#exchanges.close(
            requestID,
            error ?? new TransportClosedError({ message: 'stream closed' }),
          )
        },
      )
    }
  }

  /**
   * Reports to the consumer's handler; a throwing callback must not suppress the response still
   * owed.
   */
  #reportError(error: Error): void {
    try {
      this.#onError?.(error)
    } catch {
      // A consumer's error handler is not allowed to break message handling.
    }
  }

  get events(): EventEmitter<T['Events']> {
    return this.#events
  }

  _getNextRequestID(): RequestID {
    return this.#requestID++
  }

  async _read(): Promise<ReadableStreamReadResult<T['MessageIn']>> {
    return await this.#transport.read()
  }

  async _write(message: T['MessageOut']): Promise<void> {
    await this.#transport.write(message)
  }

  _handle(): void {
    void this.#readLoop()
  }

  async #readLoop(): Promise<void> {
    try {
      while (true) {
        const next = await this._read()
        if (next.done) {
          break
        }
        let result: Response | null | Promise<Response | null> = null
        try {
          result = this._handleMessage(next.value)
        } catch {
          // _handleMessage is defensive; never let a handler error kill the loop.
          result = null
        }
        if (result == null) {
          continue
        }
        if (result instanceof Promise) {
          // Deliberately not awaited: awaiting here is what made every mokei server handle
          // one request at a time, and made `notifications/cancelled` unreadable until the
          // request it names had already settled.
          void this.#settleRequest(result)
        } else {
          await this.#writeResponse(result)
        }
      }
      this.#close()
    } catch (cause) {
      this.#close(
        cause instanceof Error
          ? cause
          : new TransportClosedError({ message: 'Transport read failed', cause }),
      )
    }
  }

  async #settleRequest(pending: Promise<Response | null>): Promise<void> {
    let response: Response | null = null
    try {
      response = await pending
    } catch {
      // The request branch of `_handleMessage` turns handler failures into error responses;
      // a rejection here is a defect in that branch, not something to kill the loop over.
      return
    }
    if (response != null) {
      await this.#writeResponse(response)
    }
  }

  /**
   * @internal Out-of-band response write, tracked so `dispose()` waits for it; never rejects (a
   * failed write is dropped). For a subclass answering a request whose handler already returned.
   */
  _writeResponse(response: Response): Promise<void> {
    return this.#writeResponse(response)
  }

  async #writeResponse(response: Response): Promise<void> {
    const write = (async () => {
      try {
        await this._write(response as T['MessageOut'])
      } catch {
        // A failed response write is not fatal; transport death surfaces on next read.
      }
    })()
    const tracked = write.finally(() => {
      this.#pendingWrites.delete(tracked)
    })
    this.#pendingWrites.add(tracked)
    await tracked
  }

  /**
   * Awaits every response write in flight. Snapshots first: a concurrent `.finally()` mutates the
   * `Set`; later writes are a later caller's concern.
   */
  async #flushPendingWrites(): Promise<void> {
    if (this.#pendingWrites.size === 0) {
      return
    }
    await Promise.allSettled(Array.from(this.#pendingWrites))
  }

  #close(reason?: Error): void {
    if (this.#closed) {
      return
    }
    this.#closed = true
    this.#unsubscribeStreamEvents?.()
    this.#endPendingRequests(reason ?? new TransportClosedError())
    this._onTransportClosed(reason)
  }

  #endPendingRequests(reason: Error): void {
    this.#exchanges.endAll(reason)
    this.#continuations.clearAll(reason)
    // Outbound exchanges are not the only thing a closed transport strands: a handler still
    // running has nobody left to answer, so it is told the connection is gone. Covers both
    // `#dispose()` and a peer EOF, which both funnel through `#close()`.
    this.#scheduler.abortAll(reason)
  }

  async #dispose(): Promise<void> {
    this.#disposing = true
    const reason = new TransportClosedError({ message: 'Transport disposed' })
    // Explicit dispose only: gives a subclass a chance to resolve any held
    // `subscriptions/listen` terminals so their graceful result can still be written. A peer
    // EOF runs `#close()` directly and never reaches this hook.
    await this.#flushBeforeClose(reason)
    this.#close(reason)
    // Backstop: a write can start just after `#flushBeforeClose` checked `#pendingWrites` (e.g. the
    // SERVER_SHUTTING_DOWN rejection from the read loop). Same deadline keeps disposal bounded.
    await this.#awaitPendingWritesWithDeadline()
    await this.#transport.dispose()
  }

  /**
   * @internal Runs once on explicit `dispose()`, before the transport closes and held responses are
   * flushed; a server resolves held `subscriptions/listen` terminals here. Not called on peer EOF.
   */
  _beforeTransportClose(_reason: Error): void | Promise<void> {}

  /**
   * Pre-close teardown under one deadline ({@link HELD_RESPONSE_FLUSH_DEADLINE_MS}):
   * `_beforeTransportClose`, then held terminals. Best-effort; leftovers go to `#close`'s
   * `abortAll`.
   */
  async #flushBeforeClose(reason: Error): Promise<void> {
    const flush = (async () => {
      // Caught separately so a throwing hook does not skip the held-response flush.
      try {
        await this._beforeTransportClose(reason)
      } catch (cause) {
        this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
      }
      if (this.#heldRequests.size > 0) {
        try {
          await Promise.all(Array.from(this.#heldRequests.values(), (held) => held.settled))
        } catch (cause) {
          this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
        }
      }
      // Also let in-flight response writes land (e.g. SERVER_SHUTTING_DOWN for a request arriving
      // after `#disposing`); `#dispose`'s backstop catches later ones.
      await this.#flushPendingWrites()
    })()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        flush,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, HELD_RESPONSE_FLUSH_DEADLINE_MS)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Bounded backstop wait for in-flight response writes, the last step before transport teardown.
   * Own deadline: it runs after `#flushBeforeClose`'s race has already resolved.
   */
  async #awaitPendingWritesWithDeadline(): Promise<void> {
    if (this.#pendingWrites.size === 0) {
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.#flushPendingWrites(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, HELD_RESPONSE_FLUSH_DEADLINE_MS)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** @internal Called once when the read loop terminates. Subclasses may override to surface it. */
  _onTransportClosed(_reason?: Error): void {}

  _handleMessage(message: T['MessageIn']): Response | null | Promise<Response | null> {
    const validated = this.#validateMessageIn(message)
    if (validated.issues != null) {
      // Message is invalid for the protocol
      const id = message.id
      if (message.method != null && isRequestID(id)) {
        // Send an error response if incoming message is a request
        return this.#rejectInvalidRequest(message as Record<string, unknown>, id)
      }
      if (isRequestID(id) && this.#exchanges.has(id)) {
        // A frame carrying an id and no method is a response. Dropping it left its caller's
        // promise pending forever, with nothing to time it out.
        this.#exchanges.fail(
          id,
          new RPCError({ code: INTERNAL_ERROR, message: 'Invalid response' }),
        )
        return null
      }
      this.#reportError(new RPCError({ code: INVALID_REQUEST, message: 'Invalid message' }))
      return null
    }

    // Message is valid for protocol
    const id = validated.value.id as RequestID | undefined
    if (id == null) {
      // Message is a notification
      const notification = validated.value as
        | CancelledNotification
        | ProgressNotification
        | T['HandleNotification']
      if (notification.method === 'notifications/cancelled') {
        const cancelled = notification as CancelledNotification
        this.#scheduler.cancel(cancelled.params.requestId)
        return null
      }
      if (this.#routeStreamNotification != null) {
        let routed: { id: RequestID; frame: StreamFrame } | null = null
        try {
          routed = this.#routeStreamNotification(notification)
        } catch (cause) {
          this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
          return null
        }
        if (routed != null) {
          this.#exchanges.routeStreamFrame(routed.id, routed.frame)
          return null
        }
      }
      void this._handleNotification(notification)
      return null
    }

    if (validated.value.method == null) {
      // Message is a response -- route to its pending exchange.
      this.#exchanges.routeResponse(id, validated.value as Response)
      return null
    }

    // Message is a request -- reject it if we have begun disposing; the read loop stays live
    // during the held-response flush, but a disposing server must not start new work.
    if (this.#disposing) {
      return new RPCError({
        code: SERVER_SHUTTING_DOWN,
        message: 'Server is shutting down',
      }).toResponse(id)
    }
    // Message is a request -- the scheduler owns its signal and decides when it runs.
    return this.#scheduler.schedule(id, (signal) => {
      return toPromise(() => {
        return this._handleRequest(validated.value as T['HandleRequest'], signal)
      }).then(
        (result) => {
          if (signal.aborted) {
            return null
          }
          if (isHeldResponse(result)) {
            // Deferred: register, then free the slot keeping the request's identity.
            // `#holdRequest` writes on `terminal`; the scheduler's `reclaim` is a no-op after
            // `detach`.
            this.#holdRequest(id, result, signal)
            this.#scheduler.detach(id)
            return null
          }
          return result == null
            ? new RPCError({ code: INTERNAL_ERROR, message: 'No result' }).toResponse(id)
            : { jsonrpc: '2.0' as const, id, result }
        },
        (cause) => {
          if (signal.aborted) {
            // A cancelled request answers nothing, and its handler's abort rejection is the
            // expected outcome rather than an error the consumer needs to hear about.
            return null
          }
          this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
          return errorResponse(id, cause)
        },
      )
    })
  }

  /**
   * Error for a request that failed `validateMessageIn`: bad envelope, else `assertMethodServed`,
   * else `INVALID_PARAMS`.
   */
  #rejectInvalidRequest(message: Record<string, unknown>, id: RequestID): Response {
    const invalidRequest = new RPCError({ code: INVALID_REQUEST, message: 'Invalid request' })
    if (this.#assertMethodServed == null || !isRequestEnvelope(message)) {
      return invalidRequest.toResponse(id)
    }
    try {
      this.#assertMethodServed(message)
    } catch (cause) {
      if (cause instanceof RPCError) {
        return cause.toResponse(id)
      }
      this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
      return invalidRequest.toResponse(id)
    }
    return new RPCError({ code: INVALID_PARAMS, message: 'Invalid params' }).toResponse(id)
  }

  // TODO: handle cancel notification, delegate to handler for other notifications
  _handleNotification(
    _notification: ProgressNotification | T['HandleNotification'],
  ): void | Promise<void> {}

  _handleRequest(
    _request: T['HandleRequest'],
    _signal: AbortSignal,
  ): T['SendResult'] | Promise<T['SendResult']> {
    throw new Error('_handleRequest() method must be implemented')
  }

  /**
   * @internal Returned from `_handleRequest` to defer the response until `terminal` resolves,
   * freeing the slot. `terminal` is the `result` verbatim (not wrapped). See {@link HeldResponse}.
   */
  _holdResponse<Result>(params: {
    terminal: Promise<Result>
    beforeTerminal?: () => Promise<void>
  }): HeldResponse<Result> {
    return {
      kind: 'held',
      terminal: params.terminal,
      beforeTerminal: params.beforeTerminal,
      // Created before the caller registers/awaits, so there is no window to miss it.
      written: defer<void>(),
    }
  }

  /**
   * Tracks a held request: terminal writes the response (after `beforeTerminal`), abort writes
   * nothing, first wins. `#removeHeld` is the single cleanup path; `settled` resolves after it.
   */
  #holdRequest(id: RequestID, held: HeldResponse<unknown>, signal: AbortSignal): void {
    // Settling the deferred `_holdResponse` created is what a subclass's `complete()` awaits.
    const settled = held.written
    let done = false
    const onAbort = () => {
      if (done) {
        return
      }
      // Cancel won the race: a cancelled request answers nothing.
      done = true
      this.#removeHeld(id)
      settled.resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    this.#heldRequests.set(id, { signal, settled: settled.promise })

    held.terminal.then(
      async (result) => {
        if (done) {
          return
        }
        // Terminal won the race; claim it before the first `await` so a later cancel is ignored.
        done = true
        signal.removeEventListener('abort', onAbort)
        try {
          await held.beforeTerminal?.()
        } catch (cause) {
          this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
        }
        await this.#writeResponse({ jsonrpc: '2.0', id, result } as Response)
        this.#removeHeld(id)
        settled.resolve()
      },
      (cause) => {
        if (done) {
          return
        }
        // A rejected terminal has no result to write; surface it and clean up.
        done = true
        signal.removeEventListener('abort', onAbort)
        this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
        this.#removeHeld(id)
        settled.resolve()
      },
    )
  }

  /** The single cleanup path for a held request: removes both the RPC and scheduler records. */
  #removeHeld(id: RequestID): void {
    this.#heldRequests.delete(id)
    this.#scheduler.completeDetached(id)
  }

  async notify<Event extends keyof T['SendNotifications'] & string>(
    event: Event,
    params: T['SendNotifications'][Event]['params'],
  ): Promise<void> {
    await this._write({ jsonrpc: '2.0', method: `notifications/${event}`, params })
  }

  #startExchange(
    id: RequestID,
    controller: ExchangeController,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    controller.signal.addEventListener('abort', () => {
      if (!this.#exchanges.has(id)) {
        return
      }
      this.#exchanges.cancel(id, new Error('Cancelled'))
      this.notify('cancelled', { requestId: id }).catch(() => {})
    })

    this._write({ jsonrpc: '2.0', id, method, params } as T['MessageOut']).catch((error) => {
      if (!this.#exchanges.has(id)) {
        return
      }
      this.#exchanges.cancel(id, error)
    })

    return controller.promise
  }

  /** Aborts `controller` when `signal` fires, detaching once the exchange settles. */
  #linkSignal(controller: ExchangeController, signal: AbortSignal): void {
    const onAbort = () => {
      controller.abort()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const detach = () => {
      signal.removeEventListener('abort', onAbort)
    }
    controller.promise.then(detach, detach)
  }

  request<Method extends keyof T['SendRequests']>(
    method: Method,
    params: T['SendRequests'][Method]['Params'],
    options?: RequestOptions,
  ): Promise<T['SendRequests'][Method]['Result']> {
    // A signal already aborted at call time sends nothing on the wire.
    if (options?.signal?.aborted) {
      return Promise.reject(options.signal.reason as Error)
    }

    const id = this._getNextRequestID()
    options?.onRequestID?.(id)
    const controller = Object.assign(new AbortController(), defer())
    this.#exchanges.registerOnce(id, controller)

    const timeout = options?.timeout ?? this.#defaultRequestTimeout
    if (timeout != null) {
      const timer = setTimeout(() => {
        if (!this.#exchanges.has(id)) {
          return
        }
        this.#exchanges.cancel(
          id,
          new RequestTimeoutError({ message: `Request timed out after ${timeout}ms` }),
        )
        this.notify('cancelled', { requestId: id }).catch(() => {})
      }, timeout)
      controller.promise.then(
        () => clearTimeout(timer),
        () => clearTimeout(timer),
      )
    }

    if (options?.signal != null) {
      this.#linkSignal(controller, options.signal)
    }

    return this.#startExchange(id, controller, method as string, params) as Promise<
      T['SendRequests'][Method]['Result']
    >
  }

  /**
   * @internal Register a streaming exchange (MRTR, SEP-2322): a request answered by
   * interleaved frames. No wire path produces stream frames yet; exercised by tests.
   */
  _registerStreamExchange(
    method: string,
    params: unknown,
    handlers?: StreamHandlers,
    options?: RequestOptions,
  ): Promise<unknown> {
    if (options?.signal?.aborted) {
      return Promise.reject(options.signal.reason as Error)
    }
    const id = this._getNextRequestID()
    options?.onRequestID?.(id)
    const controller = Object.assign(new AbortController(), defer())
    this.#exchanges.registerStream(id, controller, {
      ...handlers,
      onSettle: (settle) => {
        this.#continuations.clearForExchange(id, new Error(`Exchange settled (${settle.reason})`))
        handlers?.onSettle?.(settle)
      },
    })
    if (options?.signal != null) {
      this.#linkSignal(controller, options.signal)
    }
    return this.#startExchange(id, controller, method, params)
  }
}
