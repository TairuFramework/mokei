import type { FetchLike } from './transport.js'

export const REQUEST_TIMEOUT: unique symbol = Symbol('dev.mokei/request-timeout')

export type TimedRequestInit = RequestInit & { [REQUEST_TIMEOUT]?: number }

export class RequestTimeoutError extends Error {
  #timeout: number

  constructor(timeout: number) {
    super(`Request timed out after ${timeout}ms`)
    this.name = 'RequestTimeoutError'
    this.#timeout = timeout
  }

  get timeout(): number {
    return this.#timeout
  }
}

export function requestTimeoutOf(init: RequestInit | undefined): number | undefined {
  return (init as TimedRequestInit | undefined)?.[REQUEST_TIMEOUT]
}

export function linkSignals(
  signals: Array<AbortSignal | null | undefined>,
  timeoutMs?: number,
  timeoutReason?: unknown,
): { signal: AbortSignal; clearTimer: () => void } {
  const controller = new AbortController()
  for (const signal of signals) {
    if (signal == null) continue
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  if (timeoutMs != null && !controller.signal.aborted) {
    timer = setTimeout(() => controller.abort(timeoutReason), timeoutMs)
  }
  return { signal: controller.signal, clearTimer: () => clearTimeout(timer) }
}

export function withRequestTimeout(fetch: FetchLike): FetchLike {
  return async (url, init) => {
    const timeout = requestTimeoutOf(init)
    if (timeout == null) return fetch(url, init)
    const { [REQUEST_TIMEOUT]: _tag, ...rest } = init as TimedRequestInit
    const timeoutError = new RequestTimeoutError(timeout)
    const linked = linkSignals([rest.signal], timeout, timeoutError)
    try {
      return await fetch(url, { ...rest, signal: linked.signal })
    } catch (error) {
      if (linked.signal.reason === timeoutError) throw timeoutError
      throw error
    } finally {
      linked.clearTimer()
    }
  }
}
