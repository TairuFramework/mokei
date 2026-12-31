import {
  buildAuthorizationURL as buildKokuinAuthorizationURL,
  deriveCodeChallenge,
  exchangeCode,
  generateCodeVerifier,
  generateState,
  type OAuthProviderDefinition,
  OAuthTokenError,
  refreshToken as redeemRefreshToken,
  type TokenResponse,
} from '@kokuin/oauth'
import { createRuntime, type Runtime } from '@sozai/runtime'

import { AuthRequiredError } from '../errors.js'
import { interactionOf } from '../interaction.js'
import {
  linkSignals,
  REQUEST_TIMEOUT,
  requestTimeoutOf,
  type TimedRequestInit,
} from '../request-timeout.js'
import type { FetchLike, FetchMiddleware } from '../transport.js'
import { parseBearerChallenge, splitScopes } from './challenge.js'
import { discover, isSecureOrLoopbackURL, parseResourceMetadataURL } from './discovery.js'
import { canonicalResource } from './resource.js'
import type { StoredTokens, TokenStore } from './store.js'
import { createMemoryTokenStore, tokenStoreKey } from './store.js'

export type AuthorizationHandler = {
  authorize(params: {
    buildAuthorizationURL(redirectURI: string): string
    state: string
    signal?: AbortSignal
  }): Promise<{ code: string; state: string; redirectURI: string }>
}

export type OAuthClientConfig = {
  clientID: string
  scopes?: Array<string>
  resource?: string
  handler: AuthorizationHandler
  store?: TokenStore
  clockSkewSeconds?: number
  now?: () => number
  selectAuthServer?: (servers: Array<string>) => string
  stepUp?: boolean
  runtime?: Runtime
  authorizationTimeout?: number
}

export const DEFAULT_AUTHORIZATION_TIMEOUT = 600_000

export function untilAborted<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    run()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function unionScopes(...lists: Array<ReadonlyArray<string> | undefined>): Array<string> {
  return [...new Set(lists.flatMap((list) => list ?? []))]
}

function coversScopes(tokens: StoredTokens, wanted: ReadonlyArray<string>): boolean {
  const held = new Set([...(tokens.requestedScopes ?? []), ...splitScopes(tokens.scope)])
  return wanted.every((scope) => held.has(scope))
}

export function nearExpiry(tokens: StoredTokens, now: () => number, skew: number): boolean {
  return tokens.expiresAt != null && tokens.expiresAt - skew <= now()
}

function nativeDefinition(params: {
  issuer?: string
  clientID: string
  authorizationEndpoint?: string
  tokenEndpoint: string
}): OAuthProviderDefinition {
  return {
    name: params.issuer ?? params.tokenEndpoint,
    mode: 'native',
    clientID: params.clientID,
    authorizationEndpoint: params.authorizationEndpoint ?? params.tokenEndpoint,
    tokenEndpoint: params.tokenEndpoint,
  }
}

export function runtimeFor(fetch: FetchLike, runtime: Runtime = createRuntime()): Runtime {
  return { ...runtime, fetch: fetch as Runtime['fetch'] }
}

export function toStoredTokens(
  data: TokenResponse,
  now: () => number,
  fallbackRefreshToken?: string,
): StoredTokens {
  if (String(data.token_type).toLowerCase() !== 'bearer') {
    throw new Error(`Unsupported token_type: ${data.token_type}`)
  }
  return {
    accessToken: data.access_token,
    tokenType: data.token_type,
    refreshToken: data.refresh_token ?? fallbackRefreshToken,
    expiresAt: data.expires_in == null ? undefined : now() + data.expires_in,
    scope: data.scope,
  }
}

export type ExchangeRefreshParams = {
  fetchUnwrapped: FetchLike
  tokenEndpoint: string
  clientID: string
  resource?: string
  refreshToken: string
  scopes?: Array<string>
  now: () => number
  signal?: AbortSignal
}

export async function exchangeRefresh(params: ExchangeRefreshParams): Promise<StoredTokens> {
  const extraParams: Record<string, string> = {}
  if (params.resource != null) extraParams.resource = params.resource
  if (params.scopes != null && params.scopes.length > 0) extraParams.scope = params.scopes.join(' ')
  const data = await redeemRefreshToken({
    definition: nativeDefinition(params),
    runtime: runtimeFor(params.fetchUnwrapped),
    refreshToken: params.refreshToken,
    extraParams,
    signal: params.signal,
  })
  return toStoredTokens(data, params.now, params.refreshToken)
}

export const DEFAULT_CLOCK_SKEW_SECONDS = 60

export function requireSecureTransportURL(url: string): void {
  const u = new URL(url)
  if (!isSecureOrLoopbackURL(u)) {
    throw new Error(
      `OAuth requires an https (or loopback) transport URL, got: ${u.protocol}//${u.host}`,
    )
  }
}

export function oauthFetchFor(next: FetchLike, init: RequestInit | undefined): FetchLike {
  const timeout = requestTimeoutOf(init)
  return timeout == null
    ? next
    : (oauthURL, oauthInit) =>
        next(oauthURL, { ...oauthInit, [REQUEST_TIMEOUT]: timeout } as TimedRequestInit)
}

export function withAuthorization(
  requestInit: RequestInit | undefined,
  tokens: StoredTokens | undefined,
): RequestInit {
  const headers = new Headers(requestInit?.headers)
  if (tokens != null) headers.set('Authorization', `${tokens.tokenType} ${tokens.accessToken}`)
  return { ...requestInit, headers }
}

function isRefreshable(
  tokens: StoredTokens | undefined,
): tokens is StoredTokens & { refreshToken: string; tokenEndpoint: string } {
  return tokens?.refreshToken != null && tokens.tokenEndpoint != null
}

function isInvalidGrant(error: unknown): boolean {
  return error instanceof OAuthTokenError && error.code === 'invalid_grant'
}

const flightsByStore = new WeakMap<TokenStore, Map<string, Promise<StoredTokens>>>()

const authorizeQueues = new WeakMap<AuthorizationHandler, Promise<void>>()

function storeFlights(store: TokenStore): Map<string, Promise<StoredTokens>> {
  let flights = flightsByStore.get(store)
  if (flights == null) {
    flights = new Map()
    flightsByStore.set(store, flights)
  }
  return flights
}

export function inFlight(store: TokenStore, key: string): Promise<StoredTokens> | undefined {
  return storeFlights(store).get(key)
}

export function withSingleFlight(params: {
  store: TokenStore
  key: string
  staleAccessToken: string | undefined
  run: () => Promise<StoredTokens>
  accept?: (current: StoredTokens) => boolean
  read?: () => Promise<StoredTokens | undefined>
}): Promise<StoredTokens> {
  const { store, key, staleAccessToken, run, accept = () => true } = params
  const read = params.read ?? (() => store.get(key))
  const flights = storeFlights(store)

  function start(): Promise<StoredTokens> {
    const flight = (async () => {
      const current = await read()
      if (current != null && current.accessToken !== staleAccessToken && accept(current)) {
        return current
      }
      return run()
    })()
    flights.set(key, flight)
    flight
      .finally(() => {
        if (flights.get(key) === flight) flights.delete(key)
      })
      .catch(() => {})
    return flight
  }

  const current = flights.get(key)
  if (current == null) return start()
  return current.catch(() => flights.get(key) ?? start())
}

function serialiseAuthorize<T>(handler: AuthorizationHandler, run: () => Promise<T>): Promise<T> {
  const previous = authorizeQueues.get(handler) ?? Promise.resolve()
  const result = previous.then(run)
  authorizeQueues.set(
    handler,
    result.then(
      () => {},
      () => {},
    ),
  )
  return result
}

type SingleFlightParams = {
  key: string
  staleAccessToken: string | undefined
  run: () => Promise<StoredTokens>
  accept?: (current: StoredTokens) => boolean
}

type RefreshAndStoreParams = {
  next: FetchLike
  key: string
  resource: string
  staleAccessToken: string
  signal?: AbortSignal
}

export function createOAuthMiddleware(config: OAuthClientConfig): FetchMiddleware {
  const now = config.now ?? (() => Math.floor(Date.now() / 1000))
  const runtime = config.runtime ?? createRuntime()
  const skew = config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS
  const store = config.store ?? createMemoryTokenStore()

  function singleFlight({
    key,
    staleAccessToken,
    run,
    accept,
  }: SingleFlightParams): Promise<StoredTokens> {
    return withSingleFlight({ store, key, staleAccessToken, run, accept })
  }

  function refreshAndStore({
    next,
    key,
    resource,
    staleAccessToken,
    signal,
  }: RefreshAndStoreParams): Promise<StoredTokens> {
    return singleFlight({
      key,
      staleAccessToken,
      run: async () => {
        let failure: { error: unknown } | undefined
        const result = await store.update(key, async (current) => {
          if (current != null && current.accessToken !== staleAccessToken) return current
          if (!isRefreshable(current)) {
            failure = { error: new Error('OAuth refresh: no refresh token stored') }
            return current
          }
          const { tokenEndpoint, refreshToken, issuer, requestedScopes } = current
          try {
            const refreshed = await exchangeRefresh({
              fetchUnwrapped: next,
              tokenEndpoint,
              clientID: config.clientID,
              resource,
              refreshToken,
              scopes: requestedScopes ?? config.scopes,
              now,
              signal,
            })
            return {
              ...refreshed,
              tokenEndpoint,
              issuer,
              ...(requestedScopes == null ? {} : { requestedScopes }),
            }
          } catch (error) {
            failure = { error }
            return isInvalidGrant(error) ? undefined : current
          }
        })
        if (failure != null) throw failure.error
        if (result == null) throw new Error('OAuth refresh: token record was removed')
        return result
      },
    })
  }

  async function authorize(params: {
    next: FetchLike
    key: string
    resource: string
    staleAccessToken: string | undefined
    wwwAuthenticate: string | null
    scopes: Array<string>
    accept?: (current: StoredTokens) => boolean
    signal?: AbortSignal
  }): Promise<StoredTokens> {
    const { next, key, resource, staleAccessToken, wwwAuthenticate, scopes, signal } = params
    const current = await store.get(key)
    if (
      current != null &&
      current.accessToken !== staleAccessToken &&
      (params.accept?.(current) ?? true)
    ) {
      return current
    }

    const resourceMetadataURL = parseResourceMetadataURL(wwwAuthenticate) ?? undefined
    const { as } = await discover({
      resource,
      resourceMetadataURL,
      fetch: next,
      grant: 'authorization_code',
      selectAuthServer: config.selectAuthServer,
      signal,
    })

    const definition = nativeDefinition({
      issuer: as.issuer,
      clientID: config.clientID,
      authorizationEndpoint: as.authorization_endpoint,
      tokenEndpoint: as.token_endpoint,
    })
    const codeVerifier = generateCodeVerifier(runtime)
    const codeChallenge = deriveCodeChallenge(codeVerifier)
    const state = generateState(runtime)

    function buildAuthorizationURL(redirectURI: string): string {
      return buildKokuinAuthorizationURL({
        definition,
        redirectURL: redirectURI,
        scopes,
        state,
        codeChallenge,
        authorizationParams: { resource },
      })
    }

    const budget = config.authorizationTimeout ?? DEFAULT_AUTHORIZATION_TIMEOUT
    const linked = linkSignals(
      [signal],
      budget,
      new Error(`OAuth authorize: no authorization within ${budget}ms`),
    )
    let result: { code: string; state: string; redirectURI: string }
    try {
      result = await untilAborted(
        () => config.handler.authorize({ buildAuthorizationURL, state, signal: linked.signal }),
        linked.signal,
      )
    } finally {
      linked.clearTimer()
    }
    if (result.state !== state) {
      throw new Error('OAuth authorize: state mismatch')
    }

    const exchanged = toStoredTokens(
      await exchangeCode({
        definition,
        runtime: runtimeFor(next, runtime),
        code: result.code,
        redirectURL: result.redirectURI,
        codeVerifier,
        extraParams: { resource },
        signal,
      }),
      now,
    )
    const tokens: StoredTokens = {
      ...exchanged,
      ...(scopes.length > 0 ? { requestedScopes: scopes } : {}),
      tokenEndpoint: as.token_endpoint,
      issuer: as.issuer,
    }
    await store.set(key, tokens)
    return tokens
  }

  return (next) => {
    return async (url, init) => {
      const signal = init?.signal ?? undefined
      const interactive = interactionOf(init) === 'allowed'
      const oauthNext = oauthFetchFor(next, init)
      requireSecureTransportURL(url)

      const resource = canonicalResource(config.resource ?? url)
      const key = tokenStoreKey({ resource, clientID: config.clientID, scopes: config.scopes })
      let tokens = await store.get(key)

      if (isRefreshable(tokens) && nearExpiry(tokens, now, skew)) {
        try {
          tokens = await refreshAndStore({
            next: oauthNext,
            key,
            resource,
            staleAccessToken: tokens.accessToken,
            signal,
          })
        } catch (error) {
          if (isInvalidGrant(error)) tokens = undefined
        }
      }

      const attach = (requestInit: RequestInit | undefined): RequestInit =>
        withAuthorization(requestInit, tokens)

      const response = await next(url, tokens != null ? attach(init) : init)
      if (response.status === 403) return await stepUp(response)
      if (response.status !== 401) return response

      await response.body?.cancel().catch(() => {})

      if (isRefreshable(tokens)) {
        try {
          tokens = await refreshAndStore({
            next: oauthNext,
            key,
            resource,
            staleAccessToken: tokens.accessToken,
            signal,
          })
          return next(url, attach(init))
        } catch {}
      }

      if (!interactive) {
        const joined = inFlight(store, key)
        if (joined == null) throw new AuthRequiredError()
        const budget = config.authorizationTimeout ?? DEFAULT_AUTHORIZATION_TIMEOUT
        const linked = linkSignals(
          [signal],
          budget,
          new Error(`OAuth authorize: no authorization within ${budget}ms`),
        )
        try {
          tokens = await untilAborted(
            () =>
              joined.catch(() => {
                throw new AuthRequiredError()
              }),
            linked.signal,
          )
        } finally {
          linked.clearTimer()
        }
        return next(url, attach(init))
      }

      const stale = tokens?.accessToken
      const wwwAuthenticate = response.headers.get('WWW-Authenticate')
      const scopes = unionScopes(
        config.scopes,
        tokens?.requestedScopes,
        splitScopes(parseBearerChallenge(wwwAuthenticate)?.scope),
      )
      const authorized = await singleFlight({
        key,
        staleAccessToken: stale,
        run: () => {
          return serialiseAuthorize(config.handler, () => {
            return authorize({
              next: oauthNext,
              key,
              resource,
              staleAccessToken: stale,
              wwwAuthenticate,
              scopes,
              signal,
            })
          })
        },
      })
      tokens = authorized
      return next(url, attach(init))

      async function stepUp(forbidden: Response): Promise<Response> {
        if (config.stepUp === false || !interactive || tokens == null) return forbidden
        const wwwAuthenticate = forbidden.headers.get('WWW-Authenticate')
        const challenge = parseBearerChallenge(wwwAuthenticate)
        if (challenge?.error !== 'insufficient_scope') return forbidden
        const challenged = splitScopes(challenge.scope)
        const held = unionScopes(config.scopes, tokens.requestedScopes, splitScopes(tokens.scope))
        if (challenged.every((scope) => held.includes(scope))) return forbidden
        await forbidden.body?.cancel().catch(() => {})

        const wanted = unionScopes(held, challenged)
        const accept = (current: StoredTokens) => coversScopes(current, wanted)
        const stale = tokens.accessToken
        const run = (staleAccessToken: string) => () =>
          serialiseAuthorize(config.handler, () => {
            return authorize({
              next: oauthNext,
              key,
              resource,
              staleAccessToken,
              wwwAuthenticate,
              scopes: wanted,
              accept,
              signal,
            })
          })
        let elevated = await singleFlight({ key, staleAccessToken: stale, run: run(stale), accept })
        if (!accept(elevated)) {
          elevated = await singleFlight({
            key,
            staleAccessToken: elevated.accessToken,
            run: run(elevated.accessToken),
            accept,
          })
        }
        tokens = elevated
        return next(url, attach(init))
      }
    }
  }
}
