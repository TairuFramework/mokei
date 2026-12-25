import type { ServerNotification, SubscriptionFilter } from '@mokei/context-protocol'
import { type Deferred, defer } from '@sozai/async'
import { EventEmitter } from '@sozai/event'

import { transportFailureOf } from './transport-failure.js'

export const ACKNOWLEDGED_METHOD = 'notifications/subscriptions/acknowledged'

export const DEFAULT_BACKOFF_BASE_MS = 1_000
export const DEFAULT_BACKOFF_CAP_MS = 30_000

export type SubscriptionNotification = ServerNotification

export type ListenSettleReason = 'result' | 'error' | 'cancel' | 'closed'
export type ListenSettle = { reason: ListenSettleReason; error?: Error }

export type ListenHandlers = {
  onNotification: (notification: SubscriptionNotification) => void
  onSettle: (settle: ListenSettle) => void
}

export type ListenHandle = {
  exchange: Promise<unknown>
  abort: (reason?: Error) => void
}

export type OpenListen = (filter: SubscriptionFilter, handlers: ListenHandlers) => ListenHandle

export type SubscriptionRetry = { attempt: number; error: Error; retryInMs: number }

export type SubscriptionDriverParams = {
  openListen: OpenListen
  filter?: SubscriptionFilter
  extraFilter?: () => SubscriptionFilter
  onNotification?: (notification: SubscriptionNotification) => void
  onError?: (error: Error) => void
  onRetry?: (retry: SubscriptionRetry) => void
  backoffBaseMs?: number
  backoffCapMs?: number
  ackTimeoutMs?: number
  delay?: (ms: number) => Promise<void>
}

export type MutationOptions = { uri: string; signal?: AbortSignal; timeout?: number }

export class SubscriptionProtocolError extends Error {
  constructor(params: SubscriptionProtocolErrorParams) {
    super(params.message, { cause: params.cause })
    this.name = 'SubscriptionProtocolError'
  }
}
export type SubscriptionProtocolErrorParams = { message: string; cause?: unknown }

export class SubscriptionStreamError extends Error {
  #retryable: boolean
  constructor(params: SubscriptionStreamErrorParams) {
    super(params.message, { cause: params.cause })
    this.name = 'SubscriptionStreamError'
    this.#retryable = params.retryable
  }

  get retryable(): boolean {
    return this.#retryable
  }
}
export type SubscriptionStreamErrorParams = { message: string; retryable: boolean; cause?: unknown }

type Generation = {
  number: number
  filter: SubscriptionFilter
  acknowledged: boolean
  retired: boolean
  abort: (reason?: Error) => void
  ack: Deferred<void>
  handlers: ListenHandlers
}

const noop = () => {}

function realDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class SubscriptionDriver {
  #openListen: OpenListen
  #baseFilter: SubscriptionFilter
  #extraFilter?: () => SubscriptionFilter
  #onError?: (error: Error) => void
  #onRetry?: (retry: SubscriptionRetry) => void
  #backoffBaseMs: number
  #backoffCapMs: number
  #ackTimeoutMs?: number
  #delay: (ms: number) => Promise<void>
  #events = new EventEmitter<{ notification: SubscriptionNotification }>()

  #desiredResources: Set<string> = new Set()
  #activeGeneration: Generation | null = null
  #pendingGeneration: Generation | null = null
  #generationCounter = 0
  #reconnectAttempt = 0
  #mutationTail: Promise<void> = Promise.resolve()
  #disposed = false

  constructor(params: SubscriptionDriverParams) {
    this.#openListen = params.openListen
    this.#baseFilter = params.filter ?? {}
    this.#extraFilter = params.extraFilter
    this.#onError = params.onError
    this.#onRetry = params.onRetry
    this.#backoffBaseMs = params.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.#backoffCapMs = params.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS
    this.#ackTimeoutMs = params.ackTimeoutMs
    this.#delay = params.delay ?? realDelay
    if (params.onNotification != null) {
      this.#events.on('notification', params.onNotification)
    }
  }

  onNotification(callback: (notification: SubscriptionNotification) => void): () => void {
    return this.#events.on('notification', callback)
  }

  subscribeResource(params: MutationOptions): Promise<void> {
    return this.#enqueueMutation((current) => {
      const next = new Set(current)
      next.add(params.uri)
      return next
    }, params)
  }

  unsubscribeResource(params: MutationOptions): Promise<void> {
    return this.#enqueueMutation((current) => {
      const next = new Set(current)
      next.delete(params.uri)
      return next
    }, params)
  }

  open(options?: { signal?: AbortSignal; timeout?: number }): Promise<void> {
    return this.#enqueue(() => {
      if (this.#disposed) {
        return Promise.reject(new Error('SubscriptionDriver disposed'))
      }
      return this.#openAndPromote(this.#desiredResources, options)
    })
  }

  dispose(): void {
    this.#disposed = true
    const pending = this.#pendingGeneration
    this.#pendingGeneration = null
    if (pending != null) {
      this.#failGeneration(pending, new Error('SubscriptionDriver disposed'))
    }
    const active = this.#activeGeneration
    this.#activeGeneration = null
    if (active != null && !active.retired) {
      active.retired = true
      active.abort(new Error('SubscriptionDriver disposed'))
    }
  }

  #enqueueMutation(
    apply: (current: Set<string>) => Set<string>,
    options: { signal?: AbortSignal; timeout?: number },
  ): Promise<void> {
    return this.#enqueue(() => {
      if (this.#disposed) {
        return Promise.reject(new Error('SubscriptionDriver disposed'))
      }
      const target = apply(this.#desiredResources)
      return this.#openAndPromote(target, options)
    })
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.#mutationTail.then(task, task)
    this.#mutationTail = run.then(noop, noop)
    return run
  }

  #filterFor(resources: Set<string>): SubscriptionFilter {
    return {
      ...this.#baseFilter,
      ...this.#extraFilter?.(),
      resourceSubscriptions: Array.from(resources).sort(),
    }
  }

  async #openAndPromote(
    target: Set<string>,
    options?: { signal?: AbortSignal; timeout?: number },
  ): Promise<void> {
    const generation = this.#allocateGeneration(this.#filterFor(target), options)
    if (generation.retired) {
      await generation.ack.promise
      return
    }
    this.#pendingGeneration = generation
    const handle = this.#openListen(generation.filter, generation.handlers)
    handle.exchange.catch(noop)
    generation.abort = handle.abort
    if (generation.retired) {
      handle.abort(new Error('Subscription candidate aborted before open completed'))
    }

    try {
      await generation.ack.promise
    } finally {
      if (this.#pendingGeneration === generation) {
        this.#pendingGeneration = null
      }
    }

    if (this.#disposed || generation.retired) {
      if (!generation.retired) {
        generation.retired = true
        generation.abort(new Error('SubscriptionDriver disposed'))
      }
      throw new SubscriptionStreamError({
        message: 'Candidate retired before promotion',
        retryable: true,
      })
    }

    const previous = this.#activeGeneration
    this.#activeGeneration = generation
    this.#desiredResources = target
    if (previous != null && !previous.retired) {
      previous.retired = true
      previous.abort(new Error('Superseded by a newer subscription filter'))
    }
  }

  #allocateGeneration(
    filter: SubscriptionFilter,
    options?: { signal?: AbortSignal; timeout?: number },
  ): Generation {
    const number = ++this.#generationCounter
    const ack = defer<void>()
    const generation: Generation = {
      number,
      filter,
      acknowledged: false,
      retired: false,
      abort: noop,
      ack,
      handlers: {
        onNotification: (n) => this.#onFrame(generation, n),
        onSettle: (s) => this.#onSettle(generation, s),
      },
    }

    const signal = options?.signal
    if (signal != null) {
      if (signal.aborted) {
        this.#failGeneration(generation, toError(signal.reason))
      } else {
        const onAbort = () => this.#failGeneration(generation, toError(signal.reason))
        signal.addEventListener('abort', onAbort, { once: true })
        ack.promise.then(
          () => signal.removeEventListener('abort', onAbort),
          () => signal.removeEventListener('abort', onAbort),
        )
      }
    }

    const timeout = options?.timeout ?? this.#ackTimeoutMs
    if (timeout != null && timeout > 0) {
      const timer = setTimeout(() => {
        this.#failGeneration(
          generation,
          new SubscriptionStreamError({
            message: `Subscription acknowledgement timed out after ${timeout}ms`,
            retryable: true,
          }),
        )
      }, timeout)
      ack.promise.then(
        () => clearTimeout(timer),
        () => clearTimeout(timer),
      )
    }

    return generation
  }

  #failGeneration(generation: Generation, error: Error): void {
    if (generation.acknowledged || generation.retired) {
      return
    }
    generation.retired = true
    generation.ack.reject(error)
    generation.abort(error)
  }

  #onFrame(generation: Generation, notification: SubscriptionNotification): void {
    if (generation.retired) {
      return
    }
    if (!generation.acknowledged) {
      if (isAcknowledged(notification)) {
        generation.acknowledged = true
        generation.ack.resolve()
      } else {
        const error = new SubscriptionProtocolError({
          message: 'First subscription frame was not an acknowledgement',
        })
        generation.retired = true
        this.#reportError(error)
        generation.ack.reject(error)
        generation.abort(error)
      }
      return
    }
    this.#emit(notification)
  }

  #onSettle(generation: Generation, settle: ListenSettle): void {
    if (generation.retired) {
      return
    }
    generation.retired = true

    if (!generation.acknowledged) {
      generation.ack.reject(settleErrorBeforeAck(settle))
      return
    }

    if (this.#activeGeneration === generation) {
      this.#activeGeneration = null
      if (settle.reason === 'closed') {
        this.#scheduleReconnect(
          settle.error ??
            new SubscriptionStreamError({ message: 'Stream closed', retryable: true }),
        )
      }
    }
  }

  #scheduleReconnect(cause: Error): void {
    if (this.#disposed) {
      return
    }
    this.#reconnectAttempt += 1
    const attempt = this.#reconnectAttempt
    const retryInMs = Math.min(this.#backoffCapMs, this.#backoffBaseMs * 2 ** (attempt - 1))
    try {
      void Promise.resolve(this.#onRetry?.({ attempt, error: cause, retryInMs })).catch(
        (error: unknown) => {
          this.#reportError(toError(error))
        },
      )
    } catch (error) {
      this.#reportError(toError(error))
    }
    this.#delay(retryInMs).then(() => {
      if (this.#disposed) {
        return
      }
      void this.#enqueue(() => this.#runReconnect())
    }, noop)
  }

  async #runReconnect(): Promise<void> {
    if (this.#disposed) {
      return
    }
    const active = this.#activeGeneration
    if (active?.acknowledged && !active.retired) {
      this.#reconnectAttempt = 0
      return
    }
    try {
      await this.#openAndPromote(this.#desiredResources)
      this.#reconnectAttempt = 0
    } catch (error) {
      const err = toError(error)
      if (isRetryable(err)) {
        this.#scheduleReconnect(err)
      } else {
        this.#reconnectAttempt = 0
        this.#reportError(err)
      }
    }
  }

  #emit(notification: SubscriptionNotification): void {
    void this.#events.emit('notification', notification).catch((error) => {
      for (const listenerError of listenerErrors(error)) this.#reportError(listenerError)
    })
  }

  #reportError(error: Error): void {
    try {
      void Promise.resolve(this.#onError?.(error)).catch(() => {})
    } catch {}
  }
}

function isAcknowledged(notification: SubscriptionNotification): boolean {
  return (notification as { method?: unknown }).method === ACKNOWLEDGED_METHOD
}

function isRetryable(error: Error): boolean {
  if (error instanceof SubscriptionStreamError) {
    return error.retryable
  }
  return transportFailureOf(error)?.kind === 'network'
}

function settleErrorBeforeAck(settle: ListenSettle): Error {
  if (settle.reason === 'closed') {
    return new SubscriptionStreamError({
      message: 'Stream closed before acknowledgement',
      retryable: true,
      cause: settle.error,
    })
  }
  return (
    settle.error ??
    new SubscriptionStreamError({
      message: `Stream settled (${settle.reason}) before acknowledgement`,
      retryable: false,
    })
  )
}

export function listenerErrors(error: unknown): Array<Error> {
  return (error instanceof AggregateError ? error.errors : [error]).map(toError)
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}
