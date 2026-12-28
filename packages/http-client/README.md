# @mokei/http-client

MCP Streamable HTTP client transport for Mokei.

Connects an MCP `ContextClient` to a server over the [MCP Streamable HTTP](https://modelcontextprotocol.io)
transport, handling session IDs, JSON and SSE responses, automatic reconnection of the
notification stream, and the protocol version header.

## Installation

```bash
pnpm add @mokei/http-client
```

## Usage

```typescript
import { createHTTPClient } from '@mokei/http-client'

// Create a ContextClient backed by the HTTP transport
const client = createHTTPClient({
  url: 'https://mcp.example.com/mcp',
  protocolVersion: '2026-07-28',
  headers: { 'X-Request-ID': crypto.randomUUID() },
  timeout: 30_000,
})

// No handshake on 2026-07-28 — the client sets itself up lazily on its first call, opening
// with one `server/discover` bounded by `setupTimeout` so a server that never answers fails
// instead of hanging.
const { tools } = await client.listTools()
```

`timeout` bounds each network call's time to response headers. A `fetchMiddleware` that rebuilds
`init` must spread it (`{ ...init, headers }`) to keep that timeout. A request carrying credentials
(`Authorization`, or any `headers` / `auth` header) never follows a redirect: a `3xx` answer fails it.

On React Native, pass a `runtime` from `@sozai/runtime-expo` for `fetch` (for example `expo/fetch`,
for streaming) and random values:

```typescript
import { createRuntime } from '@sozai/runtime-expo'
import { fetch } from 'expo/fetch'

const client = createHTTPClient({
  url: 'https://mcp.example.com/mcp',
  protocolVersion: '2026-07-28',
  runtime: createRuntime({ fetch }),
})
```

The runtime must provide `AbortSignal.timeout` and `AbortSignal.any` (used by the setup deadline
and the OAuth requests); polyfill them where missing. Its `fetch` must honour
`redirect: 'manual'`: one that follows natively sends credentials to the redirect target before
the transport can refuse the response.

`protocolVersion` is required. Pass `'2025-11-25'` to speak the older revision, which does
have a handshake:

```typescript
const client = createHTTPClient({
  url: 'https://mcp.example.com/mcp',
  protocolVersion: '2025-11-25',
})

const initialized = await client.initialize()
const { tools } = await client.listTools()
```

The `2025-11-25` session GET/SSE stream (opened to receive server-initiated notifications
outside a request/response cycle) is deprecated on `2026-07-28` (SEP-2577), though it remains
fully supported here for the deprecation window. On `2026-07-28` notifications travel on the
POST response instead, so there's no equivalent session stream on that revision — this note
does not apply to, and does not deprecate, the `2026-07-28` Streamable HTTP transport itself.

Pass `'auto'` to probe the server and speak whichever revision it supports. The result is
cached for the life of the client:

```typescript
const client = createHTTPClient({
  url: 'https://mcp.example.com/mcp',
  protocolVersion: 'auto',
})
```

For a lower-level transport you can wire into your own client, use `HTTPTransport` directly.
The transport itself is revision-agnostic — the revision is a `ContextClient` concern:

```typescript
import { HTTPTransport } from '@mokei/http-client'

const transport = new HTTPTransport({ url: 'https://mcp.example.com/mcp' })
```

Most applications connect HTTP contexts through the host via `contextHost.addHTTPContext(...)`
or `session.contextHost.addHTTPContext(...)` rather than constructing the client directly.
Those take a `protocolVersion` too, defaulting to `'auto'`.

## Connection events and reconnect

`HTTPTransport.connectionEvents` fires `connection` with `{ type: 'failed', error }` when the
network fails (including a GET stream that fails twice in a row) or `{ type: 'session-expired' }`
when the server drops the session. The host uses these to reconnect contexts opted in with
`reconnect`. `transportFailureOf(error)` (also exported from `@mokei/context-client`) reads the
`TRANSPORT_FAILURE` brand that marks an error as a transport loss. `transport.dispose({ terminateSession: false })`
skips the session-terminating `DELETE`, for a connection already lost. Reconnect attempts run in
non-interactive mode: they never call the OAuth `authorize` handler, and a server that wants a
sign-in surfaces `AuthRequiredError`.

A refused notification GET fires `{ type: 'stream-refused', status }` once for HTTP 400, 401
or 403 (including `AuthRequiredError` as 401). The connection stays live. The next successful
non-handshake POST, including a tool annotation refresh, retries the GET. These retries are
at least 30 seconds apart even if the stream opens briefly. Opening a stream allows another
refusal event. A new handshake resets both limits and replaces the stream after
`notifications/initialized`.

## OAuth

`createOAuthMiddleware({ clientID, scopes, resource, handler, store })` gives `HTTPTransport` an
OAuth 2.1 client. It attaches stored bearer tokens, refreshes them shortly before they expire,
and on a 401 discovers the authorisation server and runs PKCE through `handler`.

Tokens live in a `TokenStore`, which is a `KeyValueStore<StoredTokens>`. The generic
`KeyValueStore<V>` interface (`get`, `set`, `delete`, `keys` and an atomic `update`) and its
in-memory implementation `createMemoryStore<V>()` are exported for any other use.
`@mokei/host-node` adds `createJSONFileStore<V>(path)` and `createFileTokenStore(path)`, a JSON
file whose writes are locked across processes, and `createKeychainTokenStore()`, the OS keychain.
The default store is in memory.

- Tokens are keyed by `tokenStoreKey({ resource, clientID, scopes })`, so clients with
  different IDs or scope sets on one resource keep separate tokens.
- Every middleware sharing a store shares its in-flight refreshes and sign-ins.
- A refresh runs inside `store.update`. With the file store, processes that share a tokens file
  redeem a rotating refresh token once.
- Sign-ins through one `AuthorizationHandler` run one at a time.
- The handler's wait is outside the request `timeout`: it has its own budget,
  `authorizationTimeout` (default `600_000` ms), and the caller's `AbortSignal` still ends it.
  The handler's `signal` aborts when either fires.
- PKCE, `state`, the authorisation URL and the token requests come from `@kokuin/oauth`;
  `runtime` supplies the random values. Token failures are `OAuthTokenError`s with a `code`.

`revokeTokens({ tokens, clientID, resource })` revokes stored tokens at their authorisation server
(RFC 7009). It finds `revocation_endpoint` in the issuer's metadata and revokes the refresh token,
then the access token. It reports `unsupported` when the server has no endpoint, and skips a token
kind the server answers `unsupported_token_type` for.

### Step-up on `403 insufficient_scope`

When a server answers `403` with a `Bearer error="insufficient_scope", scope="…"` challenge, the
middleware signs in again for the configured scopes, the stored token's scopes and the challenge
scopes together. It stores the new token under the same key and retries the request once.
`StoredTokens.requestedScopes` records the wider set, so later refreshes and re-authorisations do
not narrow it. A `scope` in a 401 challenge joins the authorisation request the same way.

The middleware never prompts for scopes it has already requested. If the authorisation server
granted less than it asked for, the `403` is returned, and the transport surfaces the server's
JSON-RPC error. Concurrent `403`s for one key prompt once. Pass `stepUp: false` to return every
`403` unchanged. `parseBearerChallenge(header)` is exported for reading other challenges.

### Client credentials (machine-to-machine)

For services with no user to sign in, `createClientCredentialsMiddleware(config)` runs the OAuth
client credentials grant, authenticating with a signed `private_key_jwt` assertion. It attaches a
stored token, grants again shortly before expiry, and on a `401` discovers the pinned authorisation
server, grants, stores the token and retries once. A `403` passes through.

```typescript
import {
  createClientCredentialsMiddleware,
  createWebCryptoAssertionSigner,
} from '@mokei/http-client'

const fetchMiddleware = createClientCredentialsMiddleware({
  clientID: 'svc',
  issuer: 'https://as.example.com',
  signer: createWebCryptoAssertionSigner({ alg: 'EdDSA', privateKey }),
  scopes: ['tools:read'],
})
```

- `issuer` is pinned: it must be listed in the resource's metadata, it is the audience of every
  assertion, and only tokens obtained from it are used.
- `signer` is a `ClientAssertionSigner` (`EdDSA` or `ES256`). `createWebCryptoAssertionSigner`
  wraps a WebCrypto private key. Assertions are built by `createClientAssertion` from
  `@kokuin/oauth`, which requires `@kokuin/oauth` 0.7.7 or later.
- `scopes` default to the scopes in the `401` challenge. `resource` defaults to the canonical
  request URL and is otherwise used verbatim.
- Tokens are stored under `clientCredentialsStoreKey`, apart from authorisation-code tokens, and
  every middleware sharing a `store` shares one in-flight grant per key.

`createHTTPClient({ url, protocolVersion, clientCredentials })` (and the host's
`addHTTPContext({ clientCredentials })`) builds the middleware for you and declares the
`io.modelcontextprotocol/oauth-client-credentials` extension. It cannot be combined with
`fetchMiddleware`: they throw `clientCredentials cannot be combined with fetchMiddleware`. When you
build the transport yourself, pass the middleware as `fetchMiddleware` and set
`oauthClientCredentials: true` on the `ContextClient` so it declares the extension.

## Documentation

See the full documentation at [mokei.dev](https://mokei.dev).

## License

MIT
