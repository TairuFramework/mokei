import {
  type ErrorBodyFields,
  type ProviderError,
  type RequestErrorOptions,
  toProviderError,
} from '@mokei/model-provider'

import { codeOf, errorObject, PROVIDER_NAME, payloadError } from './error-object.js'

export { PROVIDER_NAME }

export type OpenAIErrorObject = {
  message?: string
  type?: string
  code?: string | number | null
  param?: string | null
}

export function readErrorBody(data: unknown): ErrorBodyFields {
  const error = errorObject(data)
  if (error == null) return {}
  if (typeof error === 'string') return { message: error }
  const code = codeOf(error)
  const quota = code === 'insufficient_quota' || error.type === 'insufficient_quota'
  return { code, message: error.message, retryable: quota ? false : undefined }
}

export function toOpenAIError(error: unknown, options?: RequestErrorOptions): unknown {
  return toProviderError({ ...options, provider: PROVIDER_NAME, error, readBody: readErrorBody })
}

export function streamPayloadError(payload: unknown): ProviderError | undefined {
  return payloadError({ payload, label: `${PROVIDER_NAME} stream error` })
}
