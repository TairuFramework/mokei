import type { StoredTokens } from '@mokei/http-client'

function isOptional(value: unknown, type: 'number' | 'string'): boolean {
  return value == null || typeof value === type
}

export function isStoredTokens(value: unknown): value is StoredTokens {
  if (typeof value !== 'object' || value === null) return false
  const tokens = value as Partial<Record<keyof StoredTokens, unknown>>
  return (
    typeof tokens.accessToken === 'string' &&
    typeof tokens.tokenType === 'string' &&
    isOptional(tokens.refreshToken, 'string') &&
    isOptional(tokens.expiresAt, 'number') &&
    isOptional(tokens.scope, 'string') &&
    isOptional(tokens.tokenEndpoint, 'string') &&
    isOptional(tokens.issuer, 'string') &&
    (tokens.requestedScopes == null ||
      (Array.isArray(tokens.requestedScopes) &&
        tokens.requestedScopes.every((scope) => typeof scope === 'string')))
  )
}
