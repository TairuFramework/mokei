export const SESSION_EXPIRED_CODE = -32001

export const SESSION_EXPIRED_MESSAGE = 'MCP session expired; re-initialize to start a new session'

export class SessionExpiredError extends Error {
  #code = SESSION_EXPIRED_CODE

  constructor(params: SessionExpiredErrorParams = {}) {
    super(SESSION_EXPIRED_MESSAGE, { cause: params.cause })
    this.name = 'SessionExpiredError'
  }

  get code(): number {
    return this.#code
  }
}
export type SessionExpiredErrorParams = { cause?: unknown }

export function isSessionExpiredCode(code: unknown): boolean {
  return code === SESSION_EXPIRED_CODE
}

export class AuthRequiredError extends Error {
  constructor(params: AuthRequiredErrorParams = {}) {
    super(params.message ?? 'Authorization required', { cause: params.cause })
    this.name = 'AuthRequiredError'
  }
}
export type AuthRequiredErrorParams = { message?: string; cause?: unknown }

const REDACTED_URL = '<redacted-url>'

function redactURL(url: string): string {
  try {
    const { origin } = new URL(url)
    return origin === 'null' ? REDACTED_URL : origin
  } catch {
    return REDACTED_URL
  }
}

const URL_TOKEN =
  /\b(?:https?|wss?|ftps?|file|data|blob|javascript|mailto|about|ssh|git|sftp|tel|urn):\S+/gi

function redactURLs(message: string): string {
  return message.replace(URL_TOKEN, redactURL)
}

const SAFE_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'NetworkError',
  'NotAllowedError',
  'NotFoundError',
  'InvalidStateError',
  'SecurityError',
  'DataCloneError',
  'RequestTimeoutError',
  'SessionExpiredError',
  'AuthRequiredError',
])

function sanitizeCause(cause: unknown): unknown {
  if (!(cause instanceof Error))
    return cause == null ? undefined : new Error(redactURLs(String(cause)))
  const copy = new Error(redactURLs(cause.message))
  copy.name = SAFE_ERROR_NAMES.has(cause.name) ? cause.name : 'Error'
  copy.stack = redactURLs(`${copy.name}: ${copy.message}`)
  return copy
}

export class NetworkError extends Error {
  #url: string

  constructor(params: NetworkErrorParams) {
    const { url, cause } = params
    super(
      `Network request to ${redactURL(url)} failed${cause instanceof Error ? `: ${redactURLs(cause.message)}` : ''}`,
      { cause: sanitizeCause(cause) },
    )
    this.name = 'NetworkError'
    this.#url = url
  }

  get url(): string {
    return this.#url
  }
}
export type NetworkErrorParams = { url: string; cause?: unknown }
