import { isRetryableProviderError, ProviderError } from './errors.js'
import type { MessagePart, StreamChatRequest, StreamChatResponse } from './index.js'

export type RetryPolicy = {
  retries?: number
  baseDelayMs?: number
  maxDelayMs?: number
  shouldRetry?: (error: unknown, attempt: number) => boolean
}

export const DEFAULT_RETRY_POLICY: Readonly<Required<Omit<RetryPolicy, 'shouldRetry'>>> = {
  retries: 2,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
}

export type RetryInfo = {
  attempt: number
  maxRetries: number
  error: unknown
  retryInMs: number
}

export type RetryDelayParams = {
  attempt: number
  error: unknown
  policy?: RetryPolicy
  random?: () => number
}

export function retryDelay(params: RetryDelayParams): number {
  const base = params.policy?.baseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs
  const cap = params.policy?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs
  if (params.error instanceof ProviderError && params.error.retryAfterMs != null) {
    return Math.min(cap, params.error.retryAfterMs)
  }
  const ceiling = Math.min(cap, base * 2 ** (params.attempt - 1))
  return Math.floor((params.random ?? Math.random)() * ceiling)
}

export type RetryStreamChatParams<TPart, TCall> = {
  start: () => StreamChatRequest<TPart, TCall>
  policy?: RetryPolicy | false
  signal?: AbortSignal
  onRetry?: (info: RetryInfo) => void
  random?: () => number
}

type Part<TPart, TCall> = MessagePart<TPart, TCall>

function isOutputPart(part: Part<unknown, unknown>): boolean {
  return part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'tool-call'
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

type Attempt<TPart, TCall> = {
  buffered: Array<Part<TPart, TCall>>
  reader: ReadableStreamDefaultReader<Part<TPart, TCall>> | null
  error?: { value: unknown }
}

export function retryStreamChat<TPart, TCall>(
  params: RetryStreamChatParams<TPart, TCall>,
): StreamChatRequest<TPart, TCall> {
  const policy = params.policy === false ? { retries: 0 } : (params.policy ?? {})
  const maxRetries = Math.max(0, policy.retries ?? DEFAULT_RETRY_POLICY.retries)
  const shouldRetry = policy.shouldRetry ?? ((error: unknown) => isRetryableProviderError(error))

  const controller = new AbortController()
  const signal =
    params.signal == null ? controller.signal : AbortSignal.any([params.signal, controller.signal])
  let current: StreamChatRequest<TPart, TCall> | null = null
  signal.addEventListener('abort', () => current?.abort(signal.reason), { once: true })

  async function attempt(): Promise<Attempt<TPart, TCall>> {
    const request = params.start()
    current = request
    if (signal.aborted) request.abort(signal.reason)
    let stream: StreamChatResponse<TPart, TCall>
    try {
      stream = await request
    } catch (error) {
      return { buffered: [], reader: null, error: { value: error } }
    }
    const reader = stream.getReader()
    const buffered: Array<Part<TPart, TCall>> = []
    while (true) {
      let result: ReadableStreamReadResult<Part<TPart, TCall>>
      try {
        result = await reader.read()
      } catch (error) {
        return { buffered: [], reader: null, error: { value: error } }
      }
      if (result.done) return { buffered, reader: null }
      const part = result.value
      buffered.push(part)
      if (part.type === 'error') {
        return { buffered, reader, error: { value: part.error } }
      }
      if (isOutputPart(part) || part.type === 'done') return { buffered, reader }
    }
  }

  async function run(): Promise<StreamChatResponse<TPart, TCall>> {
    for (let retry = 0; ; retry++) {
      const outcome = await attempt()
      if (outcome.error == null) return toStream(outcome)
      const error = outcome.error.value
      if (signal.aborted) {
        void outcome.reader?.cancel().catch(() => {})
        throw abortReason(signal)
      }
      if (retry >= maxRetries || !shouldRetry(error, retry + 1)) {
        if (outcome.buffered.length > 0) return toStream(outcome)
        throw error
      }
      void outcome.reader?.cancel().catch(() => {})
      const retryInMs = retryDelay({ attempt: retry + 1, error, policy, random: params.random })
      params.onRetry?.({ attempt: retry + 1, maxRetries, error, retryInMs })
      await wait(retryInMs, signal)
    }
  }

  function toStream({ buffered, reader }: Attempt<TPart, TCall>) {
    return new ReadableStream<Part<TPart, TCall>>(
      {
        async pull(stream) {
          const next = buffered.shift()
          if (next !== undefined) {
            stream.enqueue(next)
            return
          }
          if (reader == null) {
            stream.close()
            return
          }
          const result = await reader.read()
          if (result.done) {
            stream.close()
          } else {
            stream.enqueue(result.value)
          }
        },
        cancel(reason) {
          return reader?.cancel(reason)
        },
      },
      { highWaterMark: 0 },
    )
  }

  return Object.assign(run(), {
    abort: (reason?: unknown) => controller.abort(reason),
    signal,
  }) as StreamChatRequest<TPart, TCall>
}
