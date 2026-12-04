export type ContextUnavailableErrorParams = { key: string; cause?: unknown }

export class ContextUnavailableError extends Error {
  #key: string

  constructor(params: ContextUnavailableErrorParams) {
    super(`Context ${params.key} is unavailable`, { cause: params.cause })
    this.name = 'ContextUnavailableError'
    this.#key = params.key
  }

  get key(): string {
    return this.#key
  }
}

export type ReconnectExhaustedErrorParams = { key: string; attempts: number; cause?: unknown }

export class ReconnectExhaustedError extends Error {
  #key: string
  #attempts: number

  constructor(params: ReconnectExhaustedErrorParams) {
    super(`Context ${params.key} could not reconnect after ${params.attempts} attempts`, {
      cause: params.cause,
    })
    this.name = 'ReconnectExhaustedError'
    this.#key = params.key
    this.#attempts = params.attempts
  }

  get key(): string {
    return this.#key
  }

  get attempts(): number {
    return this.#attempts
  }
}

export class ReconnectDeclinedError extends Error {
  constructor(params: ReconnectDeclinedErrorParams = {}) {
    super(params.message ?? 'reconnect declined', { cause: params.cause })
    this.name = 'ReconnectDeclinedError'
  }
}
export type ReconnectDeclinedErrorParams = { message?: string; cause?: unknown }
