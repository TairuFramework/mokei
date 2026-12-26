import { ProviderError, type ProviderErrorKind } from '@mokei/model-provider'

import type { OpenAIErrorObject } from './errors.js'

export const PROVIDER_NAME = 'openai'

export function errorObject(data: unknown): OpenAIErrorObject | string | undefined {
  if (typeof data === 'string') return data
  if (typeof data !== 'object' || data == null) return undefined
  const error = (data as { error?: unknown }).error
  if (typeof error === 'string') return error
  if (typeof error !== 'object' || error == null) return undefined
  const { message, type, code } = error as Record<string, unknown>
  return {
    message: typeof message === 'string' ? message : undefined,
    type: typeof type === 'string' ? type : undefined,
    code: typeof code === 'string' || typeof code === 'number' ? code : undefined,
  }
}

export function codeOf(error: OpenAIErrorObject): string | undefined {
  if (error.code != null && error.code !== '') return String(error.code)
  return error.type ?? undefined
}

function kindFromCode(code: string | undefined): ProviderErrorKind {
  if (code == null) return 'unknown'
  if (/context_length|too_many_tokens|context_window/i.test(code)) return 'context_length'
  if (/insufficient_quota/i.test(code)) return 'rate_limit'
  if (/rate_limit/i.test(code)) return 'rate_limit'
  if (/overloaded|capacity/i.test(code)) return 'overloaded'
  if (/server_error|internal|api_error/i.test(code)) return 'server'
  if (/auth|api_key|permission/i.test(code)) return 'auth'
  if (/invalid/i.test(code)) return 'invalid_request'
  return 'unknown'
}

export function payloadError(params: {
  payload: unknown
  label: string
}): ProviderError | undefined {
  const { payload, label } = params
  const error = errorObject(payload)
  if (error == null || typeof payload === 'string') return undefined
  const fields: OpenAIErrorObject = typeof error === 'string' ? { message: error } : error
  const code = codeOf(fields)
  return new ProviderError({
    message: `${label}: ${fields.message ?? code ?? 'unknown error'}`,
    kind: kindFromCode(code),
    provider: PROVIDER_NAME,
    retryable: code === 'insufficient_quota' ? false : undefined,
    code,
    cause: payload,
  })
}

export function answerError(payload: unknown): ProviderError | undefined {
  const error = errorObject(payload)
  const isEmpty = typeof error === 'object' ? !error.message && codeOf(error) == null : !error
  return isEmpty ? undefined : payloadError({ payload, label: `${PROVIDER_NAME} error` })
}
