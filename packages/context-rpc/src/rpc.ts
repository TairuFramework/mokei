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
import { getMokeiLogger, MokeiEventEmitter } from '@mokei/logger'
import { type Deferred, Disposer, defer, toPromise } from '@sozai/async'
import type { EventEmitter } from '@sozai/event'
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

const HELD_RESPONSE_FLUSH_DEADLINE_MS = 5000

export type HeldResponse<Result> = {
  kind: 'held'
  terminal: Promise<Result>
  beforeTerminal?: () => Promise<void>
  /** @internal */
  written: Deferred<void>
}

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
  onRequestID?: (id: RequestID) => void
  signal?: AbortSignal
  timeout?: number
  allowInputRequired?: boolean
  maxTotalTimeout?: number
  traceAttributes?: Record<string, string>
}

export type WithRequestOptions<Params> = Params & RequestOptions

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

export type StreamClosedEvent = { requestID: RequestID; error?: Error }

export type StreamEventsTransport = {
  streamEvents: EventEmitter<{ closed: StreamClosedEvent }>
}

export type RPCParams<T extends RPCTypes> = {
  assertMethodServed?: (request: Request) => void
  defaultRequestTimeout?: number
  maxConcurrentRequests?: number
  maxQueuedRequests?: number
  onError?: (error: Error) => void
  routeStreamNotification?: (
    notification: ProgressNotification | T['HandleNotification'],
  ) => { id: RequestID; frame: StreamFrame } | null
  transport: TransportType<T['MessageIn'], T['MessageOut']> & Partial<StreamEventsTransport>
  validateMessageIn: Validator<T['MessageIn']>
}

type StartExchangeParams = {
  id: RequestID
  controller: ExchangeController
  method: string
  params: unknown
}

export type RegisterStreamExchangeParams = {
  method: string
  params: unknown
  handlers?: StreamHandlers
} & RequestOptions

export class ContextRPC<T extends RPCTypes> extends Disposer {
  #closed = false
  #disposing = false
  #defaultRequestTimeout?: number
  #events: EventEmitter<T['Events']>
  #requestID = 0
  #exchanges: ExchangeRegistry = new ExchangeRegistry()
  #continuations: ContinuationStore = new ContinuationStore()
  #scheduler: RequestScheduler
  #heldRequests: Map<RequestID, { signal: AbortSignal; settled: Promise<void> }> = new Map()
  #pendingWrites: Set<Promise<void>> = new Set()
  #transport: TransportType<T['MessageIn'], T['MessageOut']> & Partial<StreamEventsTransport>
  #validateMessageIn: Validator<T['MessageIn']>
  #assertMethodServed?: (request: Request) => void
  #onError?: (error: Error) => void
  #routeStreamNotification?: (
    notification: ProgressNotification | T['HandleNotification'],
  ) => { id: RequestID; frame: StreamFrame } | null
  #unsubscribeStreamEvents?: () => void

  constructor(params: RPCParams<T>) {
    super({ dispose: () => this.#dispose() })
    this.#events = new MokeiEventEmitter<T['Events']>(getMokeiLogger('mcp'))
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

  #reportError(error: Error): void {
    try {
      void Promise.resolve(this.#onError?.(error)).catch(() => {})
    } catch {}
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
          result = null
        }
        if (result == null) {
          continue
        }
        if (result instanceof Promise) {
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
      return
    }
    if (response != null) {
      await this.#writeResponse(response)
    }
  }

  /** @internal */
  _writeResponse(response: Response): Promise<void> {
    return this.#writeResponse(response)
  }

  async #writeResponse(response: Response): Promise<void> {
    const write = (async () => {
      try {
        await this._write(response as T['MessageOut'])
      } catch {}
    })()
    const tracked = write.finally(() => {
      this.#pendingWrites.delete(tracked)
    })
    this.#pendingWrites.add(tracked)
    await tracked
  }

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
    this.#scheduler.abortAll(reason)
  }

  async #dispose(): Promise<void> {
    this.#disposing = true
    const reason = new TransportClosedError({ message: 'Transport disposed' })
    await this.#flushBeforeClose(reason)
    this.#close(reason)
    await this.#awaitPendingWritesWithDeadline()
    await this.#transport.dispose()
  }

  /** @internal */
  _beforeTransportClose(_reason: Error): void | Promise<void> {}

  async #flushBeforeClose(reason: Error): Promise<void> {
    const flush = (async () => {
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

  /** @internal */
  _onTransportClosed(_reason?: Error): void {}

  _handleMessage(message: T['MessageIn']): Response | null | Promise<Response | null> {
    const validated = this.#validateMessageIn(message)
    if (validated.issues != null) {
      const id = message.id
      if (message.method != null && isRequestID(id)) {
        return this.#rejectInvalidRequest(message as Record<string, unknown>, id)
      }
      if (isRequestID(id) && this.#exchanges.has(id)) {
        this.#exchanges.fail(
          id,
          new RPCError({ code: INTERNAL_ERROR, message: 'Invalid response' }),
        )
        return null
      }
      this.#reportError(new RPCError({ code: INVALID_REQUEST, message: 'Invalid message' }))
      return null
    }

    const id = validated.value.id as RequestID | undefined
    if (id == null) {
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
      void Promise.resolve(this._handleNotification(notification)).catch((cause: unknown) => {
        this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
      })
      return null
    }

    if (validated.value.method == null) {
      this.#exchanges.routeResponse(id, validated.value as Response)
      return null
    }

    if (this.#disposing) {
      return new RPCError({
        code: SERVER_SHUTTING_DOWN,
        message: 'Server is shutting down',
      }).toResponse(id)
    }
    return this.#scheduler.schedule(id, (signal) => {
      return toPromise(() => {
        return this._handleRequest(validated.value as T['HandleRequest'], signal)
      }).then(
        (result) => {
          if (signal.aborted) {
            return null
          }
          if (isHeldResponse(result)) {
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
            return null
          }
          this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
          return errorResponse(id, cause)
        },
      )
    })
  }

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

  _handleNotification(
    _notification: ProgressNotification | T['HandleNotification'],
  ): void | Promise<void> {}

  _handleRequest(
    _request: T['HandleRequest'],
    _signal: AbortSignal,
  ): T['SendResult'] | Promise<T['SendResult']> {
    throw new Error('_handleRequest() method must be implemented')
  }

  /** @internal */
  _holdResponse<Result>(params: {
    terminal: Promise<Result>
    beforeTerminal?: () => Promise<void>
  }): HeldResponse<Result> {
    return {
      kind: 'held',
      terminal: params.terminal,
      beforeTerminal: params.beforeTerminal,
      written: defer<void>(),
    }
  }

  #holdRequest(id: RequestID, held: HeldResponse<unknown>, signal: AbortSignal): void {
    const settled = held.written
    let done = false
    const onAbort = () => {
      if (done) {
        return
      }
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
        done = true
        signal.removeEventListener('abort', onAbort)
        this.#reportError(cause instanceof Error ? cause : new Error(String(cause)))
        this.#removeHeld(id)
        settled.resolve()
      },
    )
  }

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

  #startExchange({ id, controller, method, params }: StartExchangeParams): Promise<unknown> {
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

    return this.#startExchange({ id, controller, method: method as string, params }) as Promise<
      T['SendRequests'][Method]['Result']
    >
  }

  /** @internal */
  _registerStreamExchange({
    method,
    params,
    handlers,
    signal,
    onRequestID,
  }: RegisterStreamExchangeParams): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason as Error)
    }
    const id = this._getNextRequestID()
    onRequestID?.(id)
    const controller = Object.assign(new AbortController(), defer())
    this.#exchanges.registerStream(id, controller, {
      ...handlers,
      onSettle: (settle) => {
        this.#continuations.clearForExchange(id, new Error(`Exchange settled (${settle.reason})`))
        handlers?.onSettle?.(settle)
      },
    })
    if (signal != null) {
      this.#linkSignal(controller, signal)
    }
    return this.#startExchange({ id, controller, method, params })
  }
}
