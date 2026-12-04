import type { QuestionMap, State } from './types.js'

export type SystemOneResult = {
  model: string
  answers: Record<string, unknown>
  usage: { input_tokens: number; output_tokens: number }
}

export type SystemOneBackendPredictParams = {
  state: State
  questions: QuestionMap
  model?: string
  signal?: AbortSignal
}

export type SystemOneBackend = {
  predict: (params: SystemOneBackendPredictParams) => Promise<SystemOneResult>
  close?: () => Promise<void>
}
