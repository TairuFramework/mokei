import { type RetryPolicy, TimeoutInterruption } from '@sozai/async'
import { Execution, getRetryExhaustion } from '@sozai/execution'
import { parseRetryAfter } from '@sozai/http-util'
import { JSONErrors, readJSON } from '@sozai/json'
import { AsyncResult, Result } from '@sozai/result'
import { createLazyValidator } from '@sozai/schema'
import ky, { HTTPError, type KyInstance } from 'ky'

import type { SystemOneBackend, SystemOneBackendPredictParams, SystemOneResult } from './backend.js'
import {
  SystemOneAuthError,
  SystemOneConnectionError,
  type SystemOneError,
  SystemOneInputError,
  SystemOneModelError,
  SystemOneOverloadedError,
  SystemOneRateLimitError,
  SystemOneResponseError,
  type ValidationIssue,
} from './errors.js'
import { failureCause } from './failure-cause.js'
import { retryableSystemOneError } from './retryable-error.js'
import { wireUsageSchema } from './types.js'

export type SystemOneHTTPClientParams = {
  url: string
  apiKey?: string
  headers?: Record<string, string>
  fetch?: typeof fetch
  timeout?: number
  defaultModel?: string
  retry?: RetryPolicy
}

export type HTTPSystemOneBackendParams = Omit<SystemOneHTTPClientParams, 'defaultModel'>

const validateSystemOneResult = createLazyValidator({
  type: 'object',
  properties: {
    model: { type: 'string' },
    answers: { type: 'object', additionalProperties: true },
    usage: wireUsageSchema,
  },
  required: ['model', 'answers', 'usage'],
  additionalProperties: true,
})

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function isPathKey(value: unknown): value is string | number {
  return typeof value === 'string' || typeof value === 'number'
}

function errorIssues(data: unknown): Array<ValidationIssue> {
  if (typeof data === 'string') {
    const text = stringOrNull(data.trim())
    return text == null ? [] : [{ message: text }]
  }
  if (data == null || typeof data !== 'object') {
    return []
  }
  const { detail, message, error } = data as Record<string, unknown>
  if (Array.isArray(detail)) {
    return detail.flatMap((item) => {
      const { loc, msg } = (item ?? {}) as { loc?: unknown; msg?: unknown }
      const text = stringOrNull(msg)
      if (text == null) return []
      const path = Array.isArray(loc) ? loc.filter(isPathKey) : []
      return [path.length > 0 ? { message: text, path } : { message: text }]
    })
  }
  const text =
    stringOrNull(detail) ??
    stringOrNull(message) ??
    stringOrNull(error) ??
    stringOrNull((error as { message?: unknown } | null)?.message)
  return text == null ? [] : [{ message: text }]
}

const MAX_REASON_LENGTH = 300

function withReason(message: string, issues: Array<ValidationIssue>): string {
  if (issues.length === 0) return message
  const reason = issues.map((i) => i.message).join('; ')
  return `${message}: ${reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH)}…` : reason}`
}

function retryAfterMs(response: Response): number | undefined {
  return parseRetryAfter(response.headers.get('retry-after')?.trim() ?? null, Date.now())
}

function matchError(error: unknown, baseURL: string): SystemOneError | undefined {
  if (error instanceof TimeoutInterruption) {
    return undefined
  }
  if (error instanceof HTTPError) {
    const cause = failureCause({ error, baseURL })
    const status = error.response.status
    if (status === 401 || status === 403) {
      return new SystemOneAuthError({ message: 'System One backend rejected the API key', cause })
    }
    if (status === 404) {
      return new SystemOneModelError({ message: 'Model or endpoint not found', cause })
    }
    const issues = errorIssues(error.data)
    if (status === 400 || status === 422) {
      const message = withReason(`System One backend rejected the request (${status})`, issues)
      return new SystemOneInputError({ message, issues, cause })
    }
    const message = withReason(`System One backend returned ${status}`, issues)
    if (status === 429 || status === 529) {
      const ErrorClass = status === 429 ? SystemOneRateLimitError : SystemOneOverloadedError
      return new ErrorClass({
        message,
        cause,
        status,
        retryAfterMs: retryAfterMs(error.response),
      })
    }
    return new SystemOneConnectionError({ message, cause, status })
  }
  if (
    typeof DOMException !== 'undefined' &&
    error instanceof DOMException &&
    error.name === 'AbortError'
  ) {
    return undefined
  }
  if (JSONErrors.is(error, 'INVALID_INPUT')) {
    return new SystemOneResponseError({ message: 'Response failed validation', cause: error })
  }
  return connectionError(failureCause({ error, baseURL }))
}

function connectionError(cause: unknown): SystemOneConnectionError {
  return new SystemOneConnectionError({ message: 'Failed to reach System One backend', cause })
}

export class HTTPSystemOneBackend implements SystemOneBackend {
  #http: KyInstance
  #retry: RetryPolicy | undefined
  #url: string

  constructor(params: HTTPSystemOneBackendParams) {
    this.#url = params.url
    this.#retry = params.retry
    const headers = new Headers(params.headers)
    if (params.apiKey != null && params.apiKey !== '') {
      const result = Result.attempt(
        () => headers.set('Authorization', `Bearer ${params.apiKey}`),
        () => new TypeError('Invalid API key header value'),
      )
      if (!result.ok) throw result.error
    }
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }
    if (!headers.has('Accept')) {
      headers.set('Accept', 'application/json')
    }
    this.#http = ky.create({
      prefix: params.url,
      headers,
      fetch: params.fetch,
      timeout: params.timeout,
    })
  }

  get url(): string {
    return this.#url
  }

  async predict(params: SystemOneBackendPredictParams): Promise<SystemOneResult> {
    const body = Result.attempt(() => {
      return JSON.stringify({
        state: params.state,
        questions: params.questions,
        ...(params.model === undefined ? {} : { model: params.model }),
      })
    }, connectionError)
    const result = await new Execution<SystemOneResult, SystemOneError>(
      {
        execute: (signal) => {
          return body.ok
            ? AsyncResult.attempt(
                () => this.#post(body.value, signal),
                (error) => matchError(error, this.#url),
              )
            : body
        },
        retry: this.#retry && {
          policy: this.#retry,
          retryable: (error) => {
            return error instanceof TimeoutInterruption || retryableSystemOneError(error)
          },
        },
      },
      { signal: params.signal },
    )
    if (result.ok) return result.value
    params.signal?.throwIfAborted()
    const exhaustion = getRetryExhaustion(result.error)
    if (exhaustion === undefined) throw result.error
    throw new SystemOneConnectionError({
      message:
        exhaustion.reason === 'total_timeout'
          ? 'System One request did not complete within the retry budget'
          : 'System One request timed out',
      cause: exhaustion,
    })
  }

  async #post(body: string, signal: AbortSignal): Promise<SystemOneResult> {
    const text = await this.#http.post('v1/systemone', { body, signal }).text()
    return readJSON({ text, check: validateSystemOneResult }).orThrow()
  }
}
