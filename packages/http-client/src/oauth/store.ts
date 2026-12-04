import { createMemoryStore, type KeyValueStore } from '../store.js'

export type StoredTokens = {
  accessToken: string
  tokenType: string
  refreshToken?: string
  expiresAt?: number
  scope?: string
  requestedScopes?: Array<string>
  tokenEndpoint?: string
  issuer?: string
}

export type TokenStore = KeyValueStore<StoredTokens>

export function createMemoryTokenStore(): TokenStore {
  return createMemoryStore<StoredTokens>()
}

export function tokenStoreKey(params: {
  resource: string
  clientID: string
  scopes?: Array<string>
}): string {
  const scopes = [...new Set(params.scopes ?? [])].sort()
  return JSON.stringify([params.resource, params.clientID, scopes])
}

export function parseTokenStoreKey(
  key: string,
): { resource: string; clientID: string; scopes: Array<string> } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(key)
  } catch {
    return undefined
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 3 ||
    typeof parsed[0] !== 'string' ||
    typeof parsed[1] !== 'string' ||
    !Array.isArray(parsed[2]) ||
    !parsed[2].every((scope) => typeof scope === 'string')
  ) {
    return undefined
  }
  return { resource: parsed[0], clientID: parsed[1], scopes: parsed[2] }
}

export function clientCredentialsStoreKey(params: {
  issuer: string
  resource: string
  clientID: string
  scopes?: Array<string>
}): string {
  const scopes = [...new Set(params.scopes ?? [])].sort()
  return JSON.stringify([
    'client_credentials',
    params.issuer,
    params.resource,
    params.clientID,
    scopes,
  ])
}

export function parseClientCredentialsStoreKey(
  key: string,
): { issuer: string; resource: string; clientID: string; scopes: Array<string> } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(key)
  } catch {
    return undefined
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 5 ||
    parsed[0] !== 'client_credentials' ||
    typeof parsed[1] !== 'string' ||
    typeof parsed[2] !== 'string' ||
    typeof parsed[3] !== 'string' ||
    !Array.isArray(parsed[4]) ||
    !parsed[4].every((scope) => typeof scope === 'string')
  ) {
    return undefined
  }
  return { issuer: parsed[1], resource: parsed[2], clientID: parsed[3], scopes: parsed[4] }
}
