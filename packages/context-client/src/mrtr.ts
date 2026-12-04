import type { InputRequest, InputRequiredResult, InputResponse } from '@mokei/context-protocol'
import { isInputRequiredResult } from '@mokei/context-protocol'

export type { InputRequiredResult }
export { isInputRequiredResult }

export const DEFAULT_MAX_ROUNDS = 10

export const MRTR_METHODS: ReadonlySet<string> = new Set([
  'tools/call',
  'prompts/get',
  'resources/read',
])

export const REQUEST_STATE_ONLY_PACING_MS = 250

export type InputRequiredRetryParams = {
  inputResponses?: Record<string, InputResponse>
  requestState?: string
}

export class InputRequiredRoundsExceededError extends Error {
  #method: string
  #rounds: number
  #lastResult: InputRequiredResult

  constructor(params: InputRequiredRoundsExceededErrorParams) {
    super(
      `Multi round-trip request "${params.method}" still required input after ${params.rounds} rounds`,
      { cause: params.cause },
    )
    this.name = 'InputRequiredRoundsExceededError'
    this.#method = params.method
    this.#rounds = params.rounds
    this.#lastResult = params.lastResult
  }

  get method(): string {
    return this.#method
  }
  get rounds(): number {
    return this.#rounds
  }
  get lastResult(): InputRequiredResult {
    return this.#lastResult
  }
}

export type InputRequiredRoundsExceededErrorParams = {
  method: string
  rounds: number
  lastResult: InputRequiredResult
  cause?: unknown
}

export class InputRequiredTotalTimeoutError extends Error {
  constructor(params: InputRequiredTotalTimeoutErrorParams) {
    super(
      `Multi round-trip request exceeded its maximum total timeout of ${params.maxTotalTimeout}ms after ${params.elapsed}ms`,
      { cause: params.cause },
    )
    this.name = 'InputRequiredTotalTimeoutError'
  }
}

export type InputRequiredTotalTimeoutErrorParams = {
  maxTotalTimeout: number
  elapsed: number
  cause?: unknown
}

export type RunInputRequiredFlowParams = {
  method: string
  first: Omit<InputRequiredResult, 'resultType'>
  maxRounds: number
  timeout?: number
  maxTotalTimeout?: number
  startedAt?: number
  signal?: AbortSignal
  dispatch: (key: string, request: InputRequest, signal: AbortSignal) => Promise<InputResponse>
  retry: (params: InputRequiredRetryParams, timeout?: number) => Promise<unknown>
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason as Error)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function linkedAbort(outers: Array<AbortSignal | undefined>): {
  signal: AbortSignal
  abort: (reason?: unknown) => void
  dispose: () => void
} {
  const controller = new AbortController()
  const links: Array<[AbortSignal, () => void]> = []
  for (const outer of outers) {
    if (outer == null) continue
    if (outer.aborted) {
      controller.abort(outer.reason)
      break
    }
    const onOuterAbort = () => controller.abort(outer.reason)
    outer.addEventListener('abort', onOuterAbort, { once: true })
    links.push([outer, onOuterAbort])
  }
  return {
    signal: controller.signal,
    abort: (reason?: unknown) => controller.abort(reason),
    dispose: () => {
      for (const [outer, listener] of links) outer.removeEventListener('abort', listener)
    },
  }
}

function rejectOnAbort(signal: AbortSignal): { promise: Promise<never>; dispose: () => void } {
  let onAbort = () => {}
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
  })
  promise.catch(() => {})
  signal.addEventListener('abort', onAbort, { once: true })
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) }
}

export async function runInputRequiredFlow(params: RunInputRequiredFlowParams): Promise<unknown> {
  const { method, maxRounds, timeout, maxTotalTimeout, signal, dispatch, retry } = params
  const sleep = params.sleep ?? defaultSleep
  const now = params.now ?? Date.now
  const startedAt = params.startedAt ?? now()

  let payload: Omit<InputRequiredResult, 'resultType'> = params.first
  let round = 0

  while (true) {
    round += 1
    if (round > maxRounds) {
      throw new InputRequiredRoundsExceededError({
        method: method,
        rounds: maxRounds,
        lastResult: {
          resultType: 'input_required',
          ...payload,
        } as InputRequiredResult,
      })
    }

    const entries = Object.entries(payload.inputRequests ?? {})
    let inputResponses: Record<string, InputResponse> | undefined
    if (entries.length > 0) {
      const roundAbort = linkedAbort([signal])
      const aborted = rejectOnAbort(roundAbort.signal)
      try {
        const fulfilled = await Promise.race([
          aborted.promise,
          Promise.all(
            entries.map(async ([key, request]) => {
              try {
                return [key, await dispatch(key, request, roundAbort.signal)] as const
              } catch (cause) {
                roundAbort.abort(cause)
                throw cause
              }
            }),
          ),
        ])
        if (roundAbort.signal.aborted) {
          throw roundAbort.signal.reason
        }
        inputResponses = Object.fromEntries(fulfilled)
      } finally {
        aborted.dispose()
        roundAbort.dispose()
      }
    } else {
      await sleep(REQUEST_STATE_ONLY_PACING_MS, signal)
    }

    let legTimeout = timeout
    if (maxTotalTimeout != null) {
      const elapsed = now() - startedAt
      const remaining = maxTotalTimeout - elapsed
      if (remaining <= 0) {
        throw new InputRequiredTotalTimeoutError({
          maxTotalTimeout: maxTotalTimeout,
          elapsed: elapsed,
        })
      }
      legTimeout = timeout == null ? remaining : Math.min(timeout, remaining)
    }

    const result = await retry(
      {
        ...(inputResponses != null && { inputResponses }),
        ...(payload.requestState != null && { requestState: payload.requestState }),
      },
      legTimeout,
    )
    if (!isInputRequiredResult(result)) {
      return result
    }
    payload = {
      ...(result.inputRequests != null && { inputRequests: result.inputRequests }),
      ...(result.requestState != null && { requestState: result.requestState }),
    }
  }
}
