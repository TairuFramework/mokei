import type { StandardSchemaV1 } from '@sozai/schema'

export type ValidationIssue = StandardSchemaV1.Issue

export class SystemOneError extends Error {
  constructor(params: SystemOneErrorParams) {
    super(params.message, { cause: params.cause })
    this.name = 'SystemOneError'
  }
}
export type SystemOneErrorParams = { message: string; cause?: unknown }

class ValidationError extends SystemOneError implements StandardSchemaV1.FailureResult {
  #issues: ReadonlyArray<ValidationIssue>

  constructor(params: ValidationErrorParams) {
    super(params)
    this.#issues = params.issues
  }

  get issues(): ReadonlyArray<ValidationIssue> {
    return this.#issues
  }
}
type ValidationErrorParams = SystemOneErrorParams & { issues: ReadonlyArray<ValidationIssue> }

export class SystemOneInputError extends ValidationError {
  constructor(params: SystemOneInputErrorParams) {
    super({ ...params, issues: params.issues ?? [] })
    this.name = 'SystemOneInputError'
  }
}
export type SystemOneInputErrorParams = SystemOneErrorParams & {
  issues?: ReadonlyArray<ValidationIssue>
}

export type SystemOneConnectionErrorParams = SystemOneErrorParams & {
  status?: number
}

export class SystemOneConnectionError extends SystemOneError {
  #status: number | undefined

  constructor(params: SystemOneConnectionErrorParams) {
    super(params)
    this.name = 'SystemOneConnectionError'
    this.#status = params.status
  }

  get status(): number | undefined {
    return this.#status
  }
}
export type SystemOneRetryableErrorParams = SystemOneConnectionErrorParams & {
  retryAfterMs?: number
}

class RetryableError extends SystemOneConnectionError {
  #retryAfterMs: number | undefined

  constructor(params: SystemOneRetryableErrorParams) {
    super(params)
    this.#retryAfterMs = params.retryAfterMs
  }

  get retryAfterMs(): number | undefined {
    return this.#retryAfterMs
  }
}
export class SystemOneRateLimitError extends RetryableError {
  constructor(params: SystemOneRateLimitErrorParams) {
    super(params)
    this.name = 'SystemOneRateLimitError'
  }
}
export type SystemOneRateLimitErrorParams = SystemOneRetryableErrorParams

export class SystemOneOverloadedError extends RetryableError {
  constructor(params: SystemOneOverloadedErrorParams) {
    super(params)
    this.name = 'SystemOneOverloadedError'
  }
}
export type SystemOneOverloadedErrorParams = SystemOneRetryableErrorParams

export class SystemOneAuthError extends SystemOneError {
  constructor(params: SystemOneAuthErrorParams) {
    super(params)
    this.name = 'SystemOneAuthError'
  }
}
export type SystemOneAuthErrorParams = SystemOneErrorParams

export class SystemOneResponseError extends ValidationError {
  constructor(params: SystemOneResponseErrorParams) {
    super({ ...params, issues: params.issues ?? [] })
    this.name = 'SystemOneResponseError'
  }
}
export type SystemOneResponseErrorParams = SystemOneInputErrorParams

export class SystemOneModelError extends SystemOneError {
  constructor(params: SystemOneModelErrorParams) {
    super(params)
    this.name = 'SystemOneModelError'
  }
}
export type SystemOneModelErrorParams = SystemOneErrorParams

export const SYSTEM_ONE_ERROR_META = 'dev.mokei/system-one-error'

export type SystemOneErrorInfo = {
  name: string
  status?: number
  retryAfterMs?: number
}

export function systemOneErrorInfo(error: SystemOneError): SystemOneErrorInfo {
  const info: SystemOneErrorInfo = { name: error.name }
  if (error instanceof SystemOneConnectionError && error.status !== undefined) {
    info.status = error.status
  }
  if (error instanceof RetryableError && error.retryAfterMs !== undefined) {
    info.retryAfterMs = error.retryAfterMs
  }
  return info
}

const ERROR_CONSTRUCTORS = new Map<
  string,
  new (
    params: SystemOneRetryableErrorParams & { issues: ReadonlyArray<ValidationIssue> },
  ) => SystemOneError
>([
  ['SystemOneError', SystemOneError],
  ['SystemOneInputError', SystemOneInputError],
  ['SystemOneConnectionError', SystemOneConnectionError],
  ['SystemOneRateLimitError', SystemOneRateLimitError],
  ['SystemOneOverloadedError', SystemOneOverloadedError],
  ['SystemOneAuthError', SystemOneAuthError],
  ['SystemOneResponseError', SystemOneResponseError],
  ['SystemOneModelError', SystemOneModelError],
])

export function systemOneErrorFromInfo(info: SystemOneErrorInfo, message: string): SystemOneError {
  const ErrorClass = ERROR_CONSTRUCTORS.get(info.name) ?? SystemOneError
  const params = {
    message,
    status: info.status,
    retryAfterMs: info.retryAfterMs,
    issues: [],
  }
  return new ErrorClass(params)
}
