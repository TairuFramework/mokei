import {
  type ErrorBodyFields,
  isContextLengthMessage,
  ProviderError,
  type RequestErrorOptions,
  toProviderError,
} from '@mokei/model-provider'

export const PROVIDER_NAME = 'ollama'

function errorMessage(data: unknown): string | undefined {
  if (typeof data === 'string') return data
  if (typeof data !== 'object' || data == null) return undefined
  const error = (data as { error?: unknown }).error
  return typeof error === 'string' ? error : undefined
}

export function readErrorBody(data: unknown): ErrorBodyFields {
  const message = errorMessage(data)
  return message == null ? {} : { message }
}

export function toOllamaError(error: unknown, options?: RequestErrorOptions): unknown {
  return toProviderError({ ...options, provider: PROVIDER_NAME, error, readBody: readErrorBody })
}

export function streamLineError(line: unknown): ProviderError | undefined {
  if (typeof line !== 'object' || line == null) return undefined
  const message = errorMessage(line)
  if (message == null) return undefined
  return new ProviderError({
    message: `${PROVIDER_NAME} stream error: ${message}`,
    kind: isContextLengthMessage(message) ? 'context_length' : 'unknown',
    provider: PROVIDER_NAME,
  })
}
