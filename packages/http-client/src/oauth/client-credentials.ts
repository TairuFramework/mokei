import {
  type ClientAssertionSigner,
  createClientAssertion,
  requestClientCredentialsToken,
} from '@kokuin/oauth'
import { createRuntime, type Runtime } from '@sozai/runtime'

import { StoredValueUnreadableError } from '../stored-value.js'
import type { FetchLike, FetchMiddleware } from '../transport.js'
import { parseBearerChallenge, splitScopes } from './challenge.js'
import {
  type AuthServerMetadata,
  discover,
  isSecureOrLoopbackURL,
  parseResourceMetadataURL,
} from './discovery.js'
import {
  DEFAULT_CLOCK_SKEW_SECONDS,
  nearExpiry,
  oauthFetchFor,
  requireSecureTransportURL,
  runtimeFor,
  toStoredTokens,
  untilAborted,
  withAuthorization,
  withSingleFlight,
} from './middleware.js'
import { canonicalResource } from './resource.js'
import {
  clientCredentialsStoreKey,
  createMemoryTokenStore,
  type StoredTokens,
  type TokenStore,
} from './store.js'

export { type ClientAssertionSigner, createWebCryptoAssertionSigner } from '@kokuin/oauth'

export type ClientCredentialsConfig = {
  clientID: string
  issuer: string
  signer: ClientAssertionSigner
  scopes?: Array<string>
  resource?: string
  store?: TokenStore
  clockSkewSeconds?: number
  now?: () => number
  assertionLifetimeSeconds?: number
  runtime?: Runtime
}

function validateResource(resource: string): string {
  let u: URL
  try {
    u = new URL(resource)
  } catch (cause) {
    throw new Error(`Client credentials resource must be an absolute URL, got: ${resource}`, {
      cause,
    })
  }
  if (!isSecureOrLoopbackURL(u)) {
    throw new Error(
      `Client credentials resource must be https (or loopback http), got: ${u.protocol}//${u.host}`,
    )
  }
  if (resource.includes('#')) {
    throw new Error(`Client credentials resource must not have a fragment, got: ${resource}`)
  }
  return resource
}

type RequireListedParams = {
  as: AuthServerMetadata
  field:
    | 'grant_types_supported'
    | 'token_endpoint_auth_methods_supported'
    | 'token_endpoint_auth_signing_alg_values_supported'
  value: string
  missing: string
}

function requireListed({ as, field, value, missing }: RequireListedParams): void {
  const list = as[field]
  if (list === undefined) return
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) {
    throw new Error(`AS metadata field ${field} is malformed`)
  }
  if (!list.includes(value)) throw new Error(missing)
}

function requireCompatible(as: AuthServerMetadata, alg: string): void {
  requireListed({
    as,
    field: 'grant_types_supported',
    value: 'client_credentials',
    missing: 'AS metadata does not list grant client_credentials',
  })
  requireListed({
    as,
    field: 'token_endpoint_auth_methods_supported',
    value: 'private_key_jwt',
    missing: 'AS metadata does not list auth method private_key_jwt',
  })
  requireListed({
    as,
    field: 'token_endpoint_auth_signing_alg_values_supported',
    value: alg,
    missing: `AS metadata does not list signing alg ${alg}`,
  })
}

async function reasonOnAbort<T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    throw error
  }
}

type ObtainParams = {
  key: string
  staleAccessToken: string | undefined
  run: () => Promise<StoredTokens>
  signal: AbortSignal | undefined
}

export function createClientCredentialsMiddleware(
  config: ClientCredentialsConfig,
): FetchMiddleware {
  const configuredResource = config.resource == null ? undefined : validateResource(config.resource)
  const assertionLifetimeSeconds = config.assertionLifetimeSeconds
  const now = config.now ?? (() => Math.floor(Date.now() / 1000))
  const runtime = config.runtime ?? createRuntime()
  const skew = config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS
  const store = config.store ?? createMemoryTokenStore()

  const isPinned = (tokens: StoredTokens): boolean => tokens.issuer === config.issuer

  async function readStored(key: string): Promise<StoredTokens | undefined> {
    try {
      return await store.get(key)
    } catch (error) {
      if (error instanceof StoredValueUnreadableError && error.replaceable) return undefined
      throw error
    }
  }

  function obtain({ key, staleAccessToken, run, signal }: ObtainParams): Promise<StoredTokens> {
    const wait = () => obtainPinned(key, staleAccessToken, run)
    return signal == null ? wait() : untilAborted(wait, signal)
  }

  async function obtainPinned(
    key: string,
    staleAccessToken: string | undefined,
    run: () => Promise<StoredTokens>,
  ): Promise<StoredTokens> {
    const read = () => readStored(key)
    let obtained = await withSingleFlight({
      store,
      key,
      staleAccessToken,
      run,
      accept: isPinned,
      read,
    })
    if (!isPinned(obtained)) {
      obtained = await withSingleFlight({
        store,
        key,
        staleAccessToken: obtained.accessToken,
        run,
        accept: isPinned,
        read,
      })
    }
    if (!isPinned(obtained)) {
      throw new Error(`OAuth client credentials: token record is not from issuer ${config.issuer}`)
    }
    return obtained
  }

  async function grantAndStore(params: {
    next: FetchLike
    key: string
    resource: string
    tokenEndpoint: string
    scopes: Array<string>
    signal?: AbortSignal
  }): Promise<StoredTokens> {
    const { next, key, resource, tokenEndpoint, scopes, signal } = params
    const assertion = await createClientAssertion({
      signer: config.signer,
      clientID: config.clientID,
      audience: config.issuer,
      lifetimeSeconds: assertionLifetimeSeconds,
      now,
      runtime,
    })
    signal?.throwIfAborted()
    const data = await requestClientCredentialsToken({
      runtime: runtimeFor(next, runtime),
      tokenEndpoint,
      clientID: config.clientID,
      assertion,
      scope: scopes.length > 0 ? scopes.join(' ') : undefined,
      extraParams: { resource },
      signal,
    })
    const tokens: StoredTokens = {
      ...toStoredTokens(data, now),
      ...(scopes.length > 0 ? { requestedScopes: scopes } : {}),
      tokenEndpoint,
      issuer: config.issuer,
    }
    signal?.throwIfAborted()
    await store.set(key, tokens)
    return tokens
  }

  return (next) => {
    return async (url, init) => {
      const signal = init?.signal ?? undefined
      const oauthNext = oauthFetchFor(next, init)
      requireSecureTransportURL(url)

      const resource = configuredResource ?? canonicalResource(url)
      const key = clientCredentialsStoreKey({
        issuer: config.issuer,
        resource,
        clientID: config.clientID,
        scopes: config.scopes,
      })
      const stored = await readStored(key)
      let tokens = stored != null && isPinned(stored) ? stored : undefined

      if (tokens?.tokenEndpoint != null && nearExpiry(tokens, now, skew)) {
        const { tokenEndpoint, accessToken } = tokens
        const scopes = tokens.requestedScopes ?? config.scopes ?? []
        try {
          tokens = await obtain({
            key,
            staleAccessToken: accessToken,
            run: () =>
              reasonOnAbort(signal, () =>
                grantAndStore({ next: oauthNext, key, resource, tokenEndpoint, scopes, signal }),
              ),
            signal,
          })
        } catch {}
      }

      const attach = (requestInit: RequestInit | undefined): RequestInit =>
        withAuthorization(requestInit, tokens)

      const response = await next(url, tokens != null ? attach(init) : init)
      if (response.status !== 401) return response
      await response.body?.cancel().catch(() => {})

      const wwwAuthenticate = response.headers.get('WWW-Authenticate')
      const scopes = config.scopes ?? splitScopes(parseBearerChallenge(wwwAuthenticate)?.scope)
      tokens = await obtain({
        key,
        staleAccessToken: tokens?.accessToken,
        run: () =>
          reasonOnAbort(signal, async () => {
            const { as } = await discover({
              resource,
              resourceMetadataURL: parseResourceMetadataURL(wwwAuthenticate) ?? undefined,
              fetch: oauthNext,
              grant: 'client_credentials',
              expectedIssuer: config.issuer,
              signal,
            })
            requireCompatible(as, config.signer.alg)
            return await grantAndStore({
              next: oauthNext,
              key,
              resource,
              tokenEndpoint: as.token_endpoint,
              scopes,
              signal,
            })
          }),
        signal,
      })
      return next(url, attach(init))
    }
  }
}

export function resolveClientCredentials(params: {
  clientCredentials?: ClientCredentialsConfig
  fetchMiddleware?: FetchMiddleware
  runtime?: Runtime
}): { fetchMiddleware?: FetchMiddleware; oauthClientCredentials?: true } {
  const { clientCredentials, fetchMiddleware, runtime } = params
  if (clientCredentials == null) return { fetchMiddleware }
  if (fetchMiddleware != null) {
    throw new Error('clientCredentials cannot be combined with fetchMiddleware')
  }
  const config =
    clientCredentials.runtime == null && runtime != null
      ? { ...clientCredentials, runtime }
      : clientCredentials
  return {
    fetchMiddleware: createClientCredentialsMiddleware(config),
    oauthClientCredentials: true,
  }
}
