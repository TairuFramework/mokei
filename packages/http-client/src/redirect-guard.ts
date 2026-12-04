import type { FetchLike } from './transport.js'

export function withCredentialRedirectGuard(
  fetch: FetchLike,
  credentialHeaders: Iterable<string>,
): FetchLike {
  const names = new Set(['authorization'])
  for (const name of credentialHeaders) names.add(name.toLowerCase())
  return async (url, init) => {
    const headers = new Headers(init?.headers)
    let credentialed = false
    for (const name of names) {
      if (headers.has(name)) {
        credentialed = true
        break
      }
    }
    if (!credentialed) return fetch(url, init)
    const redirect: RequestRedirect = init?.redirect === 'error' ? 'error' : 'manual'
    const response = await fetch(url, { ...init, redirect })
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`refused to follow a redirect with credentials (status ${response.status})`)
    }
    if (response.redirected) {
      await response.body?.cancel().catch(() => {})
      throw new Error('refused a response reached through a redirect with credentials')
    }
    return response
  }
}
