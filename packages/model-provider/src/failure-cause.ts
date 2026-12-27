function originAndPath(value: string): string {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '[invalid URL]'
    return url.origin + url.pathname
  } catch {
    return '[invalid URL]'
  }
}

type RequestError = Error & {
  request?: { url?: unknown }
  response?: { status?: unknown; statusText?: unknown }
  code?: unknown
}

export type RequestErrorOptions = {
  baseURL?: string
  apiKey?: string
  signal?: AbortSignal
}

function normalisedURL(value: string): string | undefined {
  try {
    return new URL(value).href
  } catch {
    return undefined
  }
}

function cleanMessage(error: RequestError, { baseURL, apiKey }: RequestErrorOptions): string {
  const url = error.request?.url
  let message = typeof error.message === 'string' ? error.message : ''
  if (typeof url === 'string' && url !== '') {
    message = message.replaceAll(url, () => originAndPath(url))
  }
  if (baseURL) {
    for (const value of [baseURL, baseURL.replace(/\/+$/, ''), normalisedURL(baseURL)]) {
      if (!value) continue
      const clean = originAndPath(value)
      message = message.replaceAll(value, () =>
        value.endsWith('/') ? clean : clean.replace(/\/$/, ''),
      )
    }
  }
  if (apiKey) message = message.replaceAll(apiKey, '[API key]')
  return message.replace(/[a-z][a-z\d+.-]*:\/\/[^\s"<>]+/gi, originAndPath)
}

const errorProperties = new Set(['name', 'message', 'stack', 'cause', 'code'])

export function needsCopy(error: Error, options: RequestErrorOptions): boolean {
  const seen = new Set<Error>()
  let current = error
  while (!seen.has(current)) {
    if (Object.getOwnPropertyNames(current).some((key) => !errorProperties.has(key))) return true
    if (current.message !== cleanMessage(current, options)) return true
    if (!('cause' in current)) return false
    if (!(current.cause instanceof Error)) return true
    seen.add(current)
    current = current.cause
  }
  return false
}

type CopyErrorParams = { error: RequestError; options: RequestErrorOptions; depth: number }

function copyError({ error, options, depth }: CopyErrorParams): Error {
  const copy = new Error(cleanMessage(error, options))
  if (typeof error.name === 'string') copy.name = error.name
  if (typeof error.code === 'string') Object.assign(copy, { code: error.code })
  if (depth > 0 && error.cause instanceof Error) {
    copy.cause = copyError({ error: error.cause, options, depth: depth - 1 })
  }
  return copy
}

export function failureCause(error: Error, options: RequestErrorOptions): Error {
  const copy = copyError({ error, options, depth: 3 })
  const { request, response } = error as RequestError
  if (typeof response?.status === 'number') Object.assign(copy, { status: response.status })
  if (typeof response?.statusText === 'string')
    Object.assign(copy, { statusText: response.statusText })
  if (typeof request?.url === 'string') Object.assign(copy, { url: originAndPath(request.url) })
  return copy
}
