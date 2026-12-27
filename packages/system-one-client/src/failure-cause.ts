import { HTTPError, NetworkError, TimeoutError } from 'ky'

function originAndPath(value: string): string {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[invalid URL]'
    return url.origin + url.pathname
  } catch {
    return '[invalid URL]'
  }
}

function normalisedURL(value: string): string | undefined {
  try {
    return new URL(value).href
  } catch {
    return undefined
  }
}

type CopyErrorParams = { error: Error; baseURL: string; depth: number }

function copyError({ error, baseURL, depth }: CopyErrorParams): Error {
  let message = ''
  if (error instanceof HTTPError) {
    message = `Request failed with status code ${error.response.status}`
  } else if (error instanceof NetworkError) {
    message = 'Request failed due to a network error'
  } else if (error instanceof TimeoutError) {
    message = 'Request timed out'
  } else if (typeof error.message === 'string') {
    message = error.message
    for (const value of [baseURL, baseURL.replace(/\/+$/, ''), normalisedURL(baseURL)]) {
      if (!value) continue
      const clean = originAndPath(value)
      message = message.replaceAll(value, () =>
        value.endsWith('/') ? clean : clean.replace(/\/$/, ''),
      )
    }
    message = message.replace(/[a-z][a-z\d+.-]*:\/\/[^\s"<>]+/gi, originAndPath)
  }
  const copy = new Error(message)
  if (typeof error.name === 'string') copy.name = error.name

  if ('code' in error && typeof error.code === 'string') {
    Object.assign(copy, { code: error.code })
  }
  if (depth > 0 && error.cause instanceof Error) {
    copy.cause = copyError({ error: error.cause, baseURL, depth: depth - 1 })
  }

  return copy
}

export type FailureCauseParams = { error: unknown; baseURL: string }

export function failureCause({ error, baseURL }: FailureCauseParams): Error {
  if (!(error instanceof Error)) return new Error('Unknown request failure')

  const copy = copyError({ error, baseURL, depth: 3 })
  if (error instanceof HTTPError) {
    const { status, statusText } = error.response
    Object.assign(copy, { status, statusText })
  }
  if (
    error instanceof HTTPError ||
    error instanceof NetworkError ||
    error instanceof TimeoutError
  ) {
    Object.assign(copy, { url: originAndPath(error.request.url) })
  }

  return copy
}
