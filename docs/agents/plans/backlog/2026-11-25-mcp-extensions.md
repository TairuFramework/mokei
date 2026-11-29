# MCP extensions support

Official MCP extensions (https://modelcontextprotocol.io/extensions/overview) not yet supported,
in priority order. Tasks (`io.modelcontextprotocol/tasks`) is already fully supported.

Each item is its own plan; item 1 is a prerequisite for the others.

## 1. Generic extension plumbing

Done: `docs/agents/plans/completed/2026-11-25-extension-plumbing.complete.md`.

## 2. OAuth Client Credentials

Done for `private_key_jwt`: `docs/agents/plans/completed/2026-11-25-oauth-client-credentials.complete.md`.

- Deferred, add on concrete demand, keeping the pinned-issuer and store-key rules:
  - `client_secret_basic` / `client_secret_post` client authentication (scoped out: JWT only).
  - RSA (`RS256`) keys and PEM import (scoped out: kokuin's `EdDSA` and `ES256` only).

## 3. Skills over MCP

`io.modelcontextprotocol/skills` (Beta, SEP-2640 Final).

Done for base support: `docs/agents/plans/completed/2026-11-28-skills-over-mcp.complete.md`.

Base client and server support is implemented in the `@mokei/extension-skills`, `-server`, `-client`
and `-node` packages, on the internal extension hooks: `skills/list` and `skills/get`, `skill://`
files via `resources/read` with digest and size manifests, optional `resources/directory/read`
(`directoryRead: true`), disk loading (`loadSkillCatalog`), and a verifying client
(`createSkillsClient`, `readSkillFile`, `SkillVerificationError`).

Remaining follow-on work:

- Session, agent and host integration:
  - registries keyed by server label + URI;
  - user approval bound to the manifest, including activation of nested skills;
  - caches;
  - origin tagging and cross-server read rules;
  - the `allowed-tools` and code-execution gates;
  - offering skills to models in the CLI and host-desktop.
  - Keep on-demand loading: never prefetch files.
- Dynamic skills on the server (`"resources": "dynamic"`); the client already accepts them.
- Skill files in `resources/list` (`skills/list` stays the discovery path until then).
- Per-skill or per-URI auth scopes; today one catalog-wide scope list.
- Protocol revision `2025-11-25` support for the extension methods.

## 4. Events

`io.modelcontextprotocol/events` (Beta, SEP-3415 Final). Requires `2026-07-28`.

Done for poll and push: `docs/agents/plans/completed/2026-11-29-mcp-events.complete.md`.

`@mokei/extension-events-server` and `-client` on the internal extension hooks (core stream hook,
per-method cacheability, listen filter keys, hub fan-out): `events/list`, `events/poll`,
`events/stream`, `notifications/events/list_changed`, an `EventStore` interface with an in-memory
store, a resilient `watch`, and the `mokei events list|watch` CLI.

Remaining follow-on work:

- Webhook delivery (`events/subscribe`, `events/unsubscribe`): Standard Webhooks HMAC signing,
  `https` callbacks, endpoint verification and SSRF protection in `http-server`.
- Persistent `EventStore` backends (the interface allows them; only the memory store ships).
- `Mcp-Param-*` mirroring of `x-mcp-header` event arguments. Needs a generic `http-client` hook
  (today mirroring intercepts `tools/list` only). Until then `createEventCatalog` rejects
  `x-mcp-header` in `inputSchema`, and third-party servers that annotate event arguments fail over
  HTTP with `HeaderMismatch`.
- Events in `mokei inspect` (TUI) and `mokei chat` (agent wake-up), and session, agent and host
  integration. Natural consumers: flow daemon, mcp-notify, unattended agents.

## 5. MCP Apps (server side)

To be built as extension packages (`extension-apps*`) on the internal extension hooks.

`io.modelcontextprotocol/ui` (Stable, ext-apps).

- Server helpers: tool `_meta.ui.resourceUri`, `ui://` resources with
  `text/html;profile=mcp-app`, `_meta.ui.csp` / `permissions`.
- Host-side rendering (sandboxed iframe + postMessage `ui/*` dialect) only if `host-desktop`
  should render apps; out of scope until then.
- Core hook gap: `ui://` resources likely need only an async `ResourceProvider.read` that receives
  `auth` and `signal`; the provider is synchronous today.

## Parked

- **Server Cards** (Beta, destination not stated): `.well-known` metadata discovery in
  `http-server`. Revisit once the spec settles.
- **Enterprise-Managed Authorization** (Stable): RFC 8693 token exchange for an ID-JAG, then the
  `jwt-bearer` grant, plus enterprise IdP configuration. Revisit on concrete demand.
- **Experimental extensions** (interceptors, variants, tool-annotations, file-uploads,
  filesystems): no stability guarantees; wait for Beta.

