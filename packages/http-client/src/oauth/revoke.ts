import { fetchOAuthJSON, OAuthTokenError } from '@kokuin/oauth'
import type { Runtime } from '@sozai/runtime'

import type { FetchLike } from '../transport.js'
import { fetchAuthServerMetadata, isLoopbackHost } from './discovery.js'
import type { StoredTokens } from './store.js'

export type RevokeTokensParams = {
  tokens: StoredTokens
  clientID: string
  resource: string
  fetch?: FetchLike
  signal?: AbortSignal
}

export type RevokeTokensResult =
  | { status: 'revoked'; endpoint: string; revoked: Array<'refresh_token' | 'access_token'> }
  | { status: 'unsupported'; reason: string }

export async function revokeTokens(params: RevokeTokensParams): Promise<RevokeTokensResult> {
  const { tokens, clientID, signal } = params
  if (tokens.issuer == null) {
    return { status: 'unsupported', reason: 'the stored tokens record no authorisation server' }
  }
  const fetch = params.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const as = await fetchAuthServerMetadata({
    issuer: tokens.issuer,
    fetch,
    grant: 'authorization_code',
    allowLoopback: isLoopbackHost(new URL(params.resource).hostname),
    signal,
  })
  const endpoint = as.revocation_endpoint
  if (endpoint == null) {
    return {
      status: 'unsupported',
      reason: `${tokens.issuer} does not advertise a revocation_endpoint`,
    }
  }
  const revoked: Array<'refresh_token' | 'access_token'> = []
  const pairs: Array<['refresh_token' | 'access_token', string | undefined]> = [
    ['refresh_token', tokens.refreshToken],
    ['access_token', tokens.accessToken],
  ]
  for (const [hint, token] of pairs) {
    if (token == null) continue
    try {
      await fetchOAuthJSON({
        runtime: { fetch: fetch as Runtime['fetch'] },
        url: endpoint,
        contentType: 'application/x-www-form-urlencoded',
        body: new URLSearchParams({ token, token_type_hint: hint, client_id: clientID }).toString(),
        signal,
      })
    } catch (error) {
      if (error instanceof OAuthTokenError && error.code === 'unsupported_token_type') {
        continue
      }
      throw error
    }
    revoked.push(hint)
  }
  return { status: 'revoked', endpoint, revoked }
}
