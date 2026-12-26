import { type Check, checkInput, type InvalidInputError, readJSON } from '@sozai/json'

import { ProviderError } from './errors.js'

export type InvalidAnswerErrorParams = { provider: string; cause?: InvalidInputError }

export function invalidAnswerError(params: InvalidAnswerErrorParams): ProviderError {
  return new ProviderError({
    message: `${params.provider} sent an invalid answer`,
    kind: 'unknown',
    provider: params.provider,
    cause: params.cause,
  })
}

export type CheckAnswerParams<T> = { provider: string; value: unknown; check: Check<T> }

export function checkAnswer<T>(params: CheckAnswerParams<T>): T {
  const { provider, value, check } = params
  const result = checkInput(value, check)
  if (result.ok) return result.value
  throw invalidAnswerError({ provider, cause: result.error })
}

export function isStreamItemText(text: string): boolean {
  return text.trimStart().startsWith('{')
}

export type ReadStreamItemParams<T> = { provider: string; text: string; check: Check<T> }

export function readStreamItem<T>(params: ReadStreamItemParams<T>): T | undefined {
  const { provider, text, check } = params
  if (!isStreamItemText(text)) return undefined
  const result = readJSON({ text, check })
  if (result.ok) return result.value
  throw invalidAnswerError({ provider, cause: result.error })
}
