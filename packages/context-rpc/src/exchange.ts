import { INTERNAL_ERROR, type RequestID, type Response } from '@mokei/context-protocol'
import type { Deferred } from '@sozai/async'

import { isErrorResponse, RPCError } from './error.js'

export type ExchangeController = Deferred<unknown> & AbortController

export type SettleReason = 'result' | 'error' | 'cancel' | 'closed'

export type StreamSettle = { reason: SettleReason; error?: Error }

export type StreamHandlers = {
  onProgress?: (value: unknown) => void
  onInputRequest?: (token: string, value: unknown) => void
  onSettle?: (settle: StreamSettle) => void
}

export type StreamFrame =
  | { type: 'progress'; value: unknown }
  | { type: 'input-request'; token: string; value: unknown }
  | { type: 'result'; value: unknown }
  | { type: 'error'; error: Error }

type OnceExchange = { kind: 'once'; controller: ExchangeController }
type StreamExchange = { kind: 'stream'; controller: ExchangeController; handlers: StreamHandlers }
type PendingExchange = OnceExchange | StreamExchange

type Outcome = { ok: true; value: unknown } | { ok: false; error: Error }

type SettleParams = {
  id: RequestID
  exchange: PendingExchange
  reason: SettleReason
  outcome: Outcome
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

export class ExchangeRegistry {
  #exchanges: Map<RequestID, PendingExchange> = new Map()

  #settle({ id, exchange, reason, outcome }: SettleParams): void {
    this.#exchanges.delete(id)
    if (outcome.ok) {
      exchange.controller.resolve(outcome.value)
    } else {
      exchange.controller.reject(outcome.error)
    }
    if (exchange.kind === 'stream') {
      exchange.handlers.onSettle?.({ reason, error: outcome.ok ? undefined : outcome.error })
    }
  }

  has(id: RequestID): boolean {
    return this.#exchanges.has(id)
  }

  registerOnce(id: RequestID, controller: ExchangeController): void {
    this.#exchanges.set(id, { kind: 'once', controller })
  }

  registerStream(
    id: RequestID,
    controller: ExchangeController,
    handlers: StreamHandlers = {},
  ): void {
    this.#exchanges.set(id, { kind: 'stream', controller, handlers })
  }

  routeResponse(id: RequestID, response: Response): void {
    const exchange = this.#exchanges.get(id)
    if (exchange == null) {
      return
    }
    if (isErrorResponse(response)) {
      this.#settle({
        id,
        exchange,
        reason: 'error',
        outcome: { ok: false, error: RPCError.fromResponse(response) },
      })
    } else if ('result' in response) {
      this.#settle({
        id,
        exchange,
        reason: 'result',
        outcome: { ok: true, value: response.result },
      })
    } else {
      this.#settle({
        id,
        exchange,
        reason: 'error',
        outcome: {
          ok: false,
          error: new RPCError({ code: INTERNAL_ERROR, message: 'Malformed response' }),
        },
      })
    }
  }

  routeStreamFrame(id: RequestID, frame: StreamFrame): void {
    const exchange = this.#exchanges.get(id)
    if (exchange == null || exchange.kind !== 'stream') {
      return
    }
    switch (frame.type) {
      case 'progress':
        exchange.handlers.onProgress?.(frame.value)
        break
      case 'input-request':
        exchange.handlers.onInputRequest?.(frame.token, frame.value)
        break
      case 'result':
        this.#settle({ id, exchange, reason: 'result', outcome: { ok: true, value: frame.value } })
        break
      case 'error':
        this.#settle({
          id,
          exchange,
          reason: 'error',
          outcome: { ok: false, error: toError(frame.error) },
        })
        break
    }
  }

  cancel(id: RequestID, reason: Error): void {
    const exchange = this.#exchanges.get(id)
    if (exchange == null) {
      return
    }
    this.#settle({ id, exchange, reason: 'cancel', outcome: { ok: false, error: reason } })
  }

  fail(id: RequestID, reason: Error): void {
    const exchange = this.#exchanges.get(id)
    if (exchange == null) {
      return
    }
    this.#settle({ id, exchange, reason: 'error', outcome: { ok: false, error: reason } })
  }

  endAll(reason: Error): void {
    for (const [id, exchange] of Array.from(this.#exchanges.entries())) {
      this.#settle({ id, exchange, reason: 'closed', outcome: { ok: false, error: reason } })
    }
  }

  close(id: RequestID, reason: Error): void {
    const exchange = this.#exchanges.get(id)
    if (exchange?.kind === 'stream') {
      this.#settle({ id, exchange, reason: 'closed', outcome: { ok: false, error: reason } })
    }
  }
}
