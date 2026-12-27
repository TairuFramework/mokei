import { parseRetryAfter as parseRetryAfterHeader } from '@sozai/http-util'

import { failureCause, needsCopy, type RequestErrorOptions } from './failure-cause.js'

export type ProviderErrorKind =
  | 'rate_limit'
  | 'overloaded'
  | 'server'
  | 'network'
  | 'timeout'
  | 'auth'
  | 'invalid_request'
  | 'context_length'
  | 'unknown'

const RETRYABLE_KINDS: ReadonlySet<ProviderErrorKind> = new Set([
  'rate_limit',
  'overloaded',
  'server',
  'network',
  'timeout',
])

export function isRetryableKind(kind: ProviderErrorKind): boolean {
  return RETRYABLE_KINDS.has(kind)
}

export type ProviderErrorParams = {
  message: string
  kind: ProviderErrorKind
  provider: string
  retryable?: boolean
  status?: number
  code?: string
  retryAfterMs?: number
  cause?: unknown
}

export class ProviderError extends Error {
  #kind: ProviderErrorKind
  #provider: string
  #retryable: boolean
  #status: number | undefined
  #code: string | undefined
  #retryAfterMs: number | undefined

  constructor(params: ProviderErrorParams) {
    super(params.message, { cause: params.cause })
    this.name = 'ProviderError'
    this.#kind = params.kind
    this.#provider = params.provider
    this.#retryable = params.retryable ?? isRetryableKind(params.kind)
    this.#status = params.status
    this.#code = params.code
    this.#retryAfterMs = params.retryAfterMs
  }

  get kind(): ProviderErrorKind {
    return this.#kind
  }

  get provider(): string {
    return this.#provider
  }

  get retryable(): boolean {
    return this.#retryable
  }

  get status(): number | undefined {
    return this.#status
  }

  get code(): string | undefined {
    return this.#code
  }

  get retryAfterMs(): number | undefined {
    return this.#retryAfterMs
  }
}

export function isRetryableProviderError(error: unknown): boolean {
  return error instanceof ProviderError && error.retryable
}

export function kindFromStatus(status: number): ProviderErrorKind | undefined {
  if (status === 429) return 'rate_limit'
  if (status === 503 || status === 529) return 'overloaded'
  if (status === 408) return 'timeout'
  if (status === 401 || status === 403) return 'auth'
  if (status >= 500) return 'server'
  if (status >= 400) return 'invalid_request'
  return undefined
}

export type HeaderSource = { get(name: string): string | null }

export function parseRetryAfter(
  headers: HeaderSource,
  now: number = Date.now(),
): number | undefined {
  const ms = headers.get('retry-after-ms')
  if (ms != null) {
    const value = Number(ms)
    if (ms.trim() !== '' && Number.isFinite(value) && value >= 0) return value
  }
  return parseRetryAfterHeader(headers.get('retry-after')?.trim() ?? null, now)
}

const CONTEXT_LENGTH_PATTERN =
  /context[ _-]?(length|window)|maximum context|too many tokens|prompt is too long|input is too long/i

export function isContextLengthMessage(text: string | undefined): boolean {
  return text != null && CONTEXT_LENGTH_PATTERN.test(text)
}

export type ProviderErrorFromResponseParams = {
  provider: string
  status: number
  headers?: HeaderSource
  code?: string
  message?: string
  kind?: ProviderErrorKind
  cause?: unknown
}

export function providerErrorFromResponse(params: ProviderErrorFromResponseParams): ProviderError {
  const { provider, status, code, message } = params
  let kind = params.kind ?? kindFromStatus(status) ?? 'unknown'
  if (
    params.kind == null &&
    kind === 'invalid_request' &&
    (isContextLengthMessage(code) || isContextLengthMessage(message))
  ) {
    kind = 'context_length'
  }
  const detail = message ?? code
  return new ProviderError({
    message: `${provider} request failed with status ${status}${detail ? `: ${detail}` : ''}`,
    kind,
    provider,
    status,
    code,
    retryAfterMs: params.headers == null ? undefined : parseRetryAfter(params.headers),
    cause: params.cause,
  })
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function networkError(provider: string, cause: Error): ProviderError {
  return new ProviderError({
    message: `${provider} connection failed: ${cause.message}`,
    kind: 'network',
    provider,
    cause,
  })
}

export function providerErrorFromTransport(
  provider: string,
  error: unknown,
): ProviderError | undefined {
  return transportError({ provider, error })
}

function transportError(params: ToProviderErrorParams): ProviderError | undefined {
  const { provider, error } = params
  if (!(error instanceof Error) || isAbortError(error)) return undefined
  if (error.name === 'TimeoutError') {
    return new ProviderError({
      message: `${provider} request timed out`,
      kind: 'timeout',
      provider,
      cause: failureCause(error, params),
    })
  }
  if (
    error.name === 'TypeError' &&
    /fetch|network|socket|terminated|ECONN|reset/i.test(error.message)
  ) {
    return networkError(provider, failureCause(error, params))
  }
  return undefined
}

export function mapStreamErrors<T>(
  stream: ReadableStream<T>,
  mapError: (error: unknown) => unknown,
): ReadableStream<T> {
  const reader = stream.getReader()
  return new ReadableStream<T>(
    {
      async pull(controller) {
        let result: ReadableStreamReadResult<T>
        try {
          result = await reader.read()
        } catch (error) {
          controller.error(mapError(error))
          return
        }
        if (result.done) {
          controller.close()
        } else {
          controller.enqueue(result.value)
        }
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
}

export type ErrorBodyFields = {
  code?: string
  message?: string
  kind?: ProviderErrorKind
  retryable?: boolean
}

export type ProviderRequest<T> = {
  response: T
  mapError: (error: unknown) => unknown
  rethrow: (error: unknown) => never
}

export type CreateProviderRequest = <T>(response: T, signal?: AbortSignal) => ProviderRequest<T>

export function createProviderRequest(
  convert: (error: unknown, options: RequestErrorOptions) => unknown,
  options: RequestErrorOptions,
): CreateProviderRequest {
  return <T>(response: T, signal?: AbortSignal): ProviderRequest<T> => {
    const mapError = (error: unknown) => convert(error, { ...options, signal })
    return {
      response,
      mapError,
      rethrow(error) {
        throw mapError(error)
      },
    }
  }
}

export type ToProviderErrorParams = RequestErrorOptions & {
  provider: string
  error: unknown
  readBody?: (data: unknown) => ErrorBodyFields
}

type HTTPErrorShape = {
  response: { status: number; headers: HeaderSource }
  data?: unknown
}

function isHTTPErrorShape(error: unknown): error is Error & HTTPErrorShape {
  if (!(error instanceof Error) || error.name !== 'HTTPError') return false
  const response = (error as { response?: unknown }).response
  return (
    typeof response === 'object' &&
    response != null &&
    typeof (response as { status?: unknown }).status === 'number'
  )
}

export function toProviderError(params: ToProviderErrorParams): unknown {
  const { provider, error } = params
  if (params.signal?.aborted && error === params.signal.reason) return error
  if (error instanceof ProviderError || !(error instanceof Error) || isAbortError(error)) {
    return error
  }
  if (isHTTPErrorShape(error)) {
    const fields = error.data === undefined ? {} : (params.readBody?.(error.data) ?? {})
    const mapped = providerErrorFromResponse({
      provider,
      status: error.response.status,
      headers: error.response.headers,
      code: fields.code,
      message: fields.message,
      kind: fields.kind,
      cause: failureCause(error, params),
    })
    if (fields.retryable == null || fields.retryable === mapped.retryable) return mapped
    return new ProviderError({
      message: mapped.message,
      kind: mapped.kind,
      provider,
      retryable: fields.retryable,
      status: mapped.status,
      code: mapped.code,
      retryAfterMs: mapped.retryAfterMs,
      cause: mapped.cause,
    })
  }
  if (error.name === 'SyntaxError') {
    return new ProviderError({
      message: `${provider} sent an invalid answer`,
      kind: 'unknown',
      provider,
    })
  }
  if (error.name === 'NetworkError') {
    return networkError(provider, failureCause(error, params))
  }
  const transport = transportError(params)
  if (transport != null) return transport
  return needsCopy(error, params) ? failureCause(error, params) : error
}
