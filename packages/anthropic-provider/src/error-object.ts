import type { AnthropicErrorObject } from './errors.js'

export function readErrorObject(data: unknown): AnthropicErrorObject | undefined {
  if (typeof data !== 'object' || data == null) return undefined
  const error = (data as { error?: unknown }).error
  if (typeof error !== 'object' || error == null) return undefined
  const { type, message } = error as Record<string, unknown>
  return {
    type: typeof type === 'string' ? type : undefined,
    message: typeof message === 'string' ? message : undefined,
  }
}
