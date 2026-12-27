import {
  type ErrorBodyFields,
  isContextLengthMessage,
  ProviderError,
  type ProviderErrorKind,
  type RequestErrorOptions,
  toProviderError,
} from '@mokei/model-provider'

import { readErrorObject } from './error-object.js'

export const PROVIDER_NAME = 'anthropic'

export type AnthropicErrorObject = { type?: string; message?: string }

const KIND_BY_TYPE = new Map<string | undefined, ProviderErrorKind>(
  Object.entries({
    rate_limit_error: 'rate_limit',
    overloaded_error: 'overloaded',
    api_error: 'server',
    authentication_error: 'auth',
    permission_error: 'auth',
    not_found_error: 'invalid_request',
    request_too_large: 'invalid_request',
    timeout_error: 'timeout',
  } as const),
)

export function readErrorBody(data: unknown): ErrorBodyFields {
  if (typeof data === 'string') return { message: data }
  const error = readErrorObject(data)
  if (error == null) return {}
  return {
    code: error.type,
    message: error.message,
    kind: KIND_BY_TYPE.get(error.type),
  }
}

export function toAnthropicError(error: unknown, options?: RequestErrorOptions): unknown {
  return toProviderError({ ...options, provider: PROVIDER_NAME, error, readBody: readErrorBody })
}

export function streamEventError(error: AnthropicErrorObject): ProviderError {
  const kind =
    KIND_BY_TYPE.get(error.type) ??
    (isContextLengthMessage(error.message) ? 'context_length' : 'unknown')
  return new ProviderError({
    message: `${error.type ?? 'error'}: ${error.message ?? 'unknown error'}`,
    kind,
    provider: PROVIDER_NAME,
    code: error.type,
  })
}
