import type {
  CallToolRequest,
  CallToolResult,
  ClientCapabilities,
  ClientMessage,
  ClientNotification,
  ClientRequest,
  CommonNotifications,
  CreateMessageRequest,
  CreateMessageResult,
  CreateTaskResult,
  ElicitRequest,
  ElicitResult,
  GetPromptRequest,
  GetPromptResult,
  Implementation,
  InitializeResult,
  InputRequest,
  InputResponse,
  ListRootsRequest,
  ListRootsResult,
  Log,
  LoggingLevel,
  ProgressNotification,
  Prompt,
  ProtocolDefinition,
  ProtocolVersion,
  RequestID,
  ServerCapabilities,
  ServerMessage,
  ServerNotification,
  ServerNotifications,
  ServerRequests,
  ServerResult,
  SubscriptionFilter,
  SubscriptionsListenRequest,
  Tool,
} from '@mokei/context-protocol'
import {
  declareExtension,
  ENVELOPE_VIOLATION,
  EXTENSIONS,
  type ExtensionDefinition,
  extensionForClientMethod,
  extensionsFor,
  INPUT_REQUEST_CAPABILITIES,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  isCreateTaskResult,
  isHandshakeRequired,
  isPerRequestLogLevel,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  META_SUBSCRIPTION_ID,
  METHOD_NOT_FOUND,
  MISSING_REQUIRED_CLIENT_CAPABILITY,
  missingExtensionErrorParams,
  OAUTH_CLIENT_CREDENTIALS,
  PROTOCOL_VERSIONS,
  PROTOCOLS,
  readExtension,
  TASKS,
  UNSUPPORTED_PROTOCOL_VERSION,
} from '@mokei/context-protocol'
import {
  ContextRPC,
  type HeldResponse,
  isHeldResponse,
  RPCError,
  splitRequestOptions,
  type WithRequestOptions,
} from '@mokei/context-rpc'
import { createValidator, type Schema } from '@sozai/schema'

import {
  INSUFFICIENT_SCOPE,
  missingScopes,
  type RequestAuth,
  type ResolveAuth,
  type ServerAuth,
  toRequestAuth,
  toTaskOwner,
  withScopesMeta,
} from './auth.js'
import { applyCacheHints } from './cache.js'
import { toResourceHandlers } from './definitions.js'
import { buildDiscoverResult } from './discover.js'
import type { ExtensionMethodHandler, ServerExtension } from './extension.js'
import {
  type ExtensionStreamOptions,
  HeldStream,
  type OpenedExtensionStream,
  openExtensionStream,
} from './held-stream.js'
import {
  defaultMintRequestState,
  type InputRequiredResult,
  isInputRequiredResult,
  liftRetryParams,
  MRTR_METHODS,
  missingInputCapabilities,
  type RequestStateHooks,
  resolveRequestState,
} from './mrtr.js'
import {
  createSubscriptionHub,
  type SubscriptionHandle,
  type SubscriptionHub,
} from './subscriptions.js'
import type { TaskContext, TaskManager } from './task-manager.js'
import type { JSONValue } from './task-store.js'
import { settleToolOutcome } from './tool-outcome.js'
import { withRequestMeta } from './trace.js'
import type {
  ClientInitialize,
  CompleteHandler,
  GenericPromptHandler,
  LogParams,
  PromptDefinitions,
  ResourceDefinitions,
  ResourceHandlers,
  ServerClient,
  ServerTransport,
  ToolDefinitions,
} from './types.js'
import { MissingRequiredClientCapabilityError, MRTRNotSupportedError } from './types.js'

type MRTRContext = {
  clientCapabilities: ClientCapabilities
  inputResponses?: Record<string, InputResponse>
  requestState?: unknown
  mintRequestState: (payload: unknown) => string
}

// cf https://datatracker.ietf.org/doc/html/rfc5424#section-6.2.1
const LOGGING_LEVELS: Record<LoggingLevel, number> = {
  emergency: 0,
  alert: 1,
  critical: 2,
  error: 3,
  warning: 4,
  notice: 5,
  info: 6,
  debug: 7,
} as const

/**
 * Accepts any message shape known to any registered revision, not just the revisions this
 * instance is configured to serve: an unsupported-but-well-formed request (e.g. a `ping` on a
 * `2026-07-28`-only server) must fail with `METHOD_NOT_FOUND`/`UNSUPPORTED_PROTOCOL_VERSION`
 * from `#resolveProtocol` -- a semantic decision -- rather than `INVALID_REQUEST` from the wire
 * parser, which cannot tell "malformed" from "not what this server was configured to speak."
 * A request this union rejects is classified by `#gateRequest` (the RPC layer's
 * `assertMethodServed` hook): `METHOD_NOT_FOUND` when its method is not served,
 * `INVALID_PARAMS` when it is; only a malformed JSON-RPC envelope stays `INVALID_REQUEST`.
 */
const validateClientMessage = createValidator<Schema, ClientMessage>({
  anyOf: PROTOCOL_VERSIONS.map((version) => PROTOCOLS[version].clientMessage),
} as Schema)

/** Request methods any registered revision defines -- every other method is unknown outright. */
const KNOWN_CLIENT_METHODS: ReadonlySet<string> = new Set(
  PROTOCOL_VERSIONS.flatMap((version) => Array.from(PROTOCOLS[version].clientMethods)),
)

function requireExtension(
  definition: ExtensionDefinition,
  capabilities: ClientCapabilities | undefined,
): void {
  if (readExtension(capabilities, definition) != null) return
  throw new RPCError(missingExtensionErrorParams(definition))
}

/** Returned by `#dispatchExtension` when no extension answers the request. */
const NOT_HANDLED: unique symbol = Symbol('not handled')

export type CacheHints = {
  cacheScope?: 'public' | 'private'
  ttlMs?: number
}

export type ServerConfig = {
  name: string
  version: string
  /** Revisions this server serves. Listing both makes it serve both. */
  protocolVersions: Array<ProtocolVersion>
  cache?: CacheHints
  /** Integrity hooks for the MRTR `requestState` (SEP-2322). See {@link RequestStateHooks}. */
  requestState?: RequestStateHooks
  complete?: CompleteHandler
  prompts?: PromptDefinitions
  resources?: ResourceDefinitions
  tools?: ToolDefinitions
  tasks?: TaskManager
  /**
   * Extensions this server serves, as built by an `@mokei/extension-*-server` package. Each is
   * matched to the registry by `definition.id`. Ids must be unique, and distinct from the server's
   * own extensions.
   */
  extensions?: ReadonlyArray<ServerExtension>
  /** Advertise the OAuth client credentials extension (default `false`). */
  oauthClientCredentials?: boolean
  /** @internal test hook: extra extensions to advertise and gate. */
  _extensions?: ReadonlyArray<{
    definition: ExtensionDefinition
    settings?: Record<string, unknown>
  }>
  /** @internal test hook: registry used to look up extensions by method (default `EXTENSIONS`). */
  _registry?: ReadonlyArray<ExtensionDefinition>
  /**
   * Owns resource subscriptions (SEP-1391 `subscriptions/listen`): creates and owns a
   * {@link SubscriptionHub} bound to this server's own `events`, disposing it on teardown.
   * Mutually exclusive with `subscriptionHub` -- pass one or the other, never both.
   */
  subscriptions?: boolean
}

export type ServerParams = ServerConfig & {
  transport: ServerTransport
  /** Verified identity for every request this server handles, unless {@link resolveAuth}
   * answers for a request first. */
  auth?: ServerAuth
  /**
   * Resolves one inbound request's auth by its JSON-RPC id, for a transport that multiplexes
   * requests carrying different tokens of one subject onto a single server (the HTTP session
   * path). An `undefined` answer falls back to {@link auth}.
   */
  resolveAuth?: ResolveAuth
  /**
   * Borrows an externally-owned {@link SubscriptionHub} for stateless HTTP: the
   * server serves `subscriptions/listen` against it but neither re-subscribes its producers nor
   * disposes it. Affects capability advertising the same way `subscriptions: true` does.
   */
  subscriptionHub?: SubscriptionHub
  /**
   * Identifies this server's connection inside a shared hub, keeping subscriptions from two
   * connections that reuse the same JSON-RPC id distinct. Defaults to a process-unique value;
   * the HTTP per-POST server injects its own.
   */
  connectionID?: string
  /** Request handlers allowed to run at once (default 100). */
  maxConcurrentRequests?: number
  /** Requests allowed to wait for a slot before further requests are refused (default 1000). */
  maxQueuedRequests?: number
  /**
   * Called for an inbound frame that could neither be validated nor routed to anything --
   * an invalid notification, or a malformed frame naming an id nobody is waiting on -- and
   * for request handlers that failed. Without it such frames vanish silently.
   */
  onError?: (error: Error) => void
}

export type ServerEvents = {
  initialize: ClientInitialize
  initialized: undefined
  log: Log
  /** Signals that a subscribed resource's content changed. Consumed by the subscription hub. */
  resourceUpdated: { uri: string }
  /** Signals that the resources list changed. Consumed by the subscription hub. */
  resourcesListChanged: undefined
  /** Signals that the prompts list changed. Consumed by the subscription hub. */
  promptsListChanged: undefined
  /** Signals that the tools list changed. Consumed by the subscription hub. */
  toolsListChanged: undefined
}

type HandleNotification = ProgressNotification | ClientNotification

type ServerTypes = {
  Events: ServerEvents
  MessageIn: ClientMessage
  MessageOut: ServerMessage
  HandleNotification: HandleNotification
  HandleRequest: ClientRequest
  SendNotifications: ServerNotifications & Pick<CommonNotifications, 'progress'>
  SendRequests: ServerRequests
  // Widened to admit a held response: a `subscriptions/listen` handler returns
  // `_holdResponse(...)` instead of a result body, and the RPC layer detects it via
  // `isHeldResponse`. Every other method still returns a `ServerResult`.
  SendResult: ServerResult | HeldResponse<ServerResult>
}

/**
 * Process-unique id distinguishing one server's subscriptions from another's inside a shared
 * hub. A plain (stdio) server owns its own hub, so any stable value would do; a counter keeps it
 * RN-safe (no `crypto`) and lets the HTTP per-POST server inject its own via `connectionID`.
 */
let nextConnectionID = 0

export class ContextServer extends ContextRPC<ServerTypes> {
  #cache?: CacheHints
  #capabilities: ServerCapabilities = {}
  #client: ServerClient
  #clientInitialize?: ClientInitialize
  #clientLoggingLevel?: LoggingLevel
  #completeHandler?: CompleteHandler
  #protocolVersions: Array<ProtocolVersion>
  #requestState?: RequestStateHooks
  #serverInfo: Implementation
  #promptHandlers: Record<string, GenericPromptHandler> = {}
  #promptsList: Array<Prompt> = []
  #promptScopes: Record<string, Array<string> | undefined> = {}
  #resourceScopes?: ResourceDefinitions['scopes']
  #resources?: ResourceHandlers
  #tools: ToolDefinitions = {}
  #toolsList: Array<Tool> = []
  #tasks?: TaskManager
  /** Advertised extensions, keyed by `definition.id`. */
  #extensions = new Map<
    string,
    { definition: ExtensionDefinition; settings: Record<string, unknown> }
  >()
  /** Configured {@link ServerExtension}s, keyed by `definition.id`, in configuration order. */
  #serverExtensions = new Map<string, ServerExtension>()
  /** Client methods of the configured extensions, cacheable alongside the core ones. */
  #extensionMethods = new Set<string>()
  /** Client methods of the configured extensions answered over a held stream. */
  #streamingMethods = new Set<string>()
  /** `subscriptions/listen` filter keys declared by the registry's extensions. */
  #extensionFilterKeys = new Set<string>()
  /** `subscriptions/listen` filter keys the configured extensions add. */
  #listenFilterKeys = new Set<string>()
  /** Whether an extension declares `resources: {}` for a server without its own `resources`. */
  #extensionResources = false
  #registry: ReadonlyArray<ExtensionDefinition>
  #auth?: RequestAuth
  #resolveAuth?: ResolveAuth
  #connectionID: string
  #subscriptionHub?: SubscriptionHub
  // True when this server created the hub (owner) and must dispose it; false when it borrows one.
  #ownsHub = false
  #singleExchange = false
  /** Graceful ends of the open extension streams, run on graceful dispose. */
  #openStreams = new Set<() => Promise<void>>()

  constructor(params: ServerParams) {
    super({
      transport: params.transport,
      validateMessageIn: validateClientMessage,
      // The same gate a valid request passes, so "is this method served" has one answer.
      assertMethodServed: (request) => {
        this.#gateRequest(request as ClientRequest)
      },
      maxConcurrentRequests: params.maxConcurrentRequests,
      maxQueuedRequests: params.maxQueuedRequests,
      onError: params.onError,
    })

    this.#client = {
      createMessage: this.createMessage.bind(this),
      elicit: this.elicit.bind(this),
      listRoots: this.listRoots.bind(this),
      log: this.log.bind(this),
    }
    this.#cache = params.cache
    this.#tasks = params.tasks
    this.#auth = toRequestAuth(params.auth)
    this.#resolveAuth = params.resolveAuth
    this.#registry = params._registry ?? EXTENSIONS
    for (const definition of this.#registry) {
      for (const key of definition.listenFilterKeys ?? []) {
        this.#extensionFilterKeys.add(key)
      }
    }
    if (params.tasks != null) {
      this.#enableExtension(TASKS)
    }
    if (params.oauthClientCredentials === true) {
      this.#enableExtension(OAUTH_CLIENT_CREDENTIALS)
    }
    for (const { definition, settings } of params._extensions ?? []) {
      this.#enableExtension(definition, settings)
    }
    for (const extension of params.extensions ?? []) {
      const id = extension.definition.id
      if (this.#extensions.has(id)) {
        throw new Error(`Extension ${id} is configured more than once`)
      }
      this.#enableExtension(extension.definition, extension.settings)
      this.#serverExtensions.set(id, extension)
      const uncached = new Set(extension.uncached)
      for (const method of extension.definition.clientMethods) {
        if (!uncached.has(method)) {
          this.#extensionMethods.add(method)
        }
      }
      for (const method of extension.streaming ?? []) {
        this.#streamingMethods.add(method)
      }
      for (const key of [
        ...(extension.definition.listenFilterKeys ?? []),
        ...(extension.listen?.filterKeys ?? []),
      ]) {
        this.#listenFilterKeys.add(key)
      }
      if (extension.capabilities?.resources === true) {
        this.#extensionResources = true
      }
    }
    this.#completeHandler = params.complete
    this.#protocolVersions = params.protocolVersions
    // Freeze a copy up front so the guard below and every later `resolveRequestState` see the exact
    // hooks configured at construction: a caller holding the original object cannot mutate a
    // `verify` in after passing the guard with `mint` alone.
    const requestState =
      params.requestState == null ? undefined : Object.freeze({ ...params.requestState })
    // `verify` without `mint` is a silently broken configuration, not a legitimate one: a handler
    // that mints with the default `JSON.stringify` (there being no custom `mint` to use instead)
    // produces a string the custom `verify` was never written to accept, so every MRTR flow on
    // this server fails on its second round with no clue pointing at the missing `mint`. `mint`
    // without `verify` is fine and stays unchecked -- it is documented as the raw-passthrough mode
    // (`RequestStateHooks`), just without the default JSON encoding.
    if (requestState?.verify != null && requestState.mint == null) {
      throw new Error(
        'requestState.verify is configured without requestState.mint: pass a matching `mint` (or drop `verify`)',
      )
    }
    this.#requestState = requestState
    this.#serverInfo = { name: params.name, version: params.version }

    // Logging is always supported (the server can emit notifications/message).
    this.#capabilities.logging = {}
    // Completions only when a handler serves completion/complete.
    if (params.complete != null) {
      this.#capabilities.completions = {}
    }

    for (const [name, prompt] of Object.entries(params.prompts ?? {})) {
      // `scopes` is server-side policy, not part of the MCP `Prompt` shape: it is advertised
      // under `_meta` instead.
      const { handler, scopes, ...info } = prompt
      this.#promptHandlers[name] = handler
      this.#promptScopes[name] = scopes
      this.#promptsList.push(withScopesMeta({ name, ...info } as Prompt, scopes))
    }
    this.#promptsList.sort((a, b) => a.name.localeCompare(b.name))
    if (this.#promptsList.length !== 0) {
      this.#capabilities.prompts = { listChanged: true }
    }

    if (params.resources != null) {
      this.#capabilities.resources = { listChanged: true }
      this.#resources = toResourceHandlers(params.resources)
      this.#resourceScopes = params.resources.scopes
    } else if (this.#extensionResources) {
      // An extension serving resources still declares the capability without a `resources` param.
      this.#capabilities.resources = {}
    }

    // Owner (`subscriptions: true`) creates and owns a hub bound to its own `events`; a borrower
    // is handed one and neither re-subscribes producers to it nor disposes it. Passing both is a
    // configuration error -- the owned hub would shadow the borrowed one silently.
    if (params.subscriptions === true && params.subscriptionHub != null) {
      throw new Error(
        'Pass either `subscriptions: true` (own a hub) or `subscriptionHub` (borrow one), not both',
      )
    }
    this.#connectionID = params.connectionID ?? `context-server-${nextConnectionID++}`
    if (params.subscriptions === true) {
      // The owned hub attaches this server's extensions; a borrowed one is its creator's to attach.
      this.#subscriptionHub = createSubscriptionHub({
        events: this.events,
        tasks: this.#tasks,
        extensions: params.extensions,
      })
      this.#ownsHub = true
    } else if (params.subscriptionHub != null) {
      this.#subscriptionHub = params.subscriptionHub
    }
    // `resources.subscribe` is honest only where both halves of a served subscription exist:
    // resources to update *and* a hub to fan their updates out. Advertise it nowhere else.
    if (this.#resources != null && this.#subscriptionHub != null) {
      // The `resources` capability object was created just above alongside `#resources`.
      ;(this.#capabilities.resources as { listChanged: boolean; subscribe?: boolean }).subscribe =
        true
    }

    for (const [name, tool] of Object.entries(params.tools ?? {})) {
      // `scopes` is server-side policy, not part of the MCP `Tool` shape: it is advertised
      // under `_meta` instead.
      const { handler, scopes, ...info } = tool
      this.#tools[name] = tool
      this.#toolsList.push(withScopesMeta({ name, ...info } as Tool, scopes))
    }
    this.#toolsList.sort((a, b) => a.name.localeCompare(b.name))
    if (this.#toolsList.length !== 0) {
      this.#capabilities.tools = { listChanged: true }
    }

    this._handle()
  }

  /**
   * Client methods of the configured extensions answered over a held stream.
   *
   * @internal
   */
  get _streamingMethods(): ReadonlySet<string> {
    return this.#streamingMethods
  }

  /**
   * Marks this server's wire as one throwaway exchange, like a borrower's: the HTTP per-POST
   * server of a streaming extension method, which may have no hub to borrow. An abrupt end of its
   * stream then disposes the server, ending the exchange.
   *
   * @internal
   */
  _markSingleExchange(): void {
    this.#singleExchange = true
  }

  #enableExtension(definition: ExtensionDefinition, settings?: Record<string, unknown>): void {
    this.#extensions.set(definition.id, {
      definition,
      settings: declareExtension(definition, settings),
    })
  }

  /**
   * The OAuth scopes a request needs beyond the server-wide ones: the called tool's
   * {@link GenericToolDefinition.scopes} for `tools/call`, the prompt's for `prompts/get`, and
   * {@link ResourceDefinitions.scopes} for `resources/read`. For a configured extension's methods
   * and a `resources/read` of a URI its provider owns, the extension's
   * {@link ServerExtension.scopes} replace those (`[]` when it sets none). `[]` for any
   * other method, or an unknown tool or prompt. Reads only `method` and `params.name` /
   * `params.uri`, so a transport can check it before dispatch (the HTTP server answers
   * `403 insufficient_scope` from it).
   */
  requiredScopes(request: { method?: unknown; params?: unknown }): Array<string> {
    const extension = this.#extensionFor(request)
    if (extension != null) {
      return [...(extension.scopes ?? [])]
    }
    const params = request.params
    if (params == null || typeof params !== 'object') return []
    const { name, uri } = params as { name?: unknown; uri?: unknown }
    switch (request.method) {
      case 'tools/call':
        if (typeof name !== 'string' || !Object.hasOwn(this.#tools, name)) return []
        return [...(this.#tools[name]?.scopes ?? [])]
      case 'prompts/get':
        if (typeof name !== 'string' || !Object.hasOwn(this.#promptScopes, name)) return []
        return [...(this.#promptScopes[name] ?? [])]
      case 'resources/read': {
        const scopes = this.#resourceScopes
        if (typeof uri !== 'string' || scopes == null) return []
        return [...(typeof scopes === 'function' ? scopes(uri) : scopes)]
      }
      default:
        return []
    }
  }

  /**
   * The configured extension that answers this request: the one whose definition, looked up in
   * the registry, claims the method, or for `resources/read` the first whose provider owns the
   * URI. Such a request uses the extension's scopes and cache hints.
   */
  #extensionFor(request: { method?: unknown; params?: unknown }): ServerExtension | undefined {
    if (this.#serverExtensions.size === 0 || typeof request.method !== 'string') return undefined
    if (request.method === 'resources/read') {
      const uri = (request.params as { uri?: unknown } | undefined)?.uri
      if (typeof uri !== 'string') return undefined
      for (const extension of this.#serverExtensions.values()) {
        if (extension.resources?.owns(uri) === true) return extension
      }
      return undefined
    }
    const definition = extensionForClientMethod(request.method, this.#registry)
    return definition == null ? undefined : this.#serverExtensions.get(definition.id)
  }

  /**
   * The `inputSchema` of the tool `name` serves, or `undefined` for an unknown tool. The HTTP
   * server reads its `x-mcp-header` annotations to check `Mcp-Param-*` headers before dispatch.
   */
  toolInputSchema(name: string): Tool['inputSchema'] | undefined {
    return Object.hasOwn(this.#tools, name) ? this.#tools[name]?.inputSchema : undefined
  }

  get clientInitialize(): ClientInitialize | undefined {
    return this.#clientInitialize
  }

  /**
   * Session-scoped log: delivered when the client opted in through `logging/setLevel`
   * (`2025-11-25`). Also the `log` a handler gets on any revision where `isPerRequestLogLevel`
   * is `false`.
   */
  log(params: LogParams) {
    this.#emitLog(params, this.#clientLoggingLevel)
  }

  /**
   * Raises the `log` event, and writes `notifications/message` when `level` admits it.
   *
   * Emission and transmission are one call rather than an `events.on('log')` bridge because the
   * two revisions decide delivery from different sources -- a standing `logging/setLevel` on
   * `2025-11-25`, the request's own `_meta` on `2026-07-28`. With a bridge, the per-request
   * writer would have to emit the event to stay observable and would then get a *second*,
   * session-scoped write on a server serving both revisions. Here every `client.log()` produces
   * exactly one event and at most one frame, whichever revision the request came in on.
   */
  #emitLog(params: LogParams, level?: LoggingLevel): void {
    this.events.emit('log', params)
    if (level != null && LOGGING_LEVELS[params.level] <= LOGGING_LEVELS[level]) {
      void this._write({ jsonrpc: '2.0', method: 'notifications/message', params }).catch(() => {})
    }
  }

  elicit(params: WithRequestOptions<ElicitRequest['params']>): Promise<ElicitResult> {
    const [wireParams, options] = splitRequestOptions(params)
    return this.request('elicitation/create', wireParams, options)
  }

  listRoots(params: WithRequestOptions<ListRootsRequest['params']> = {}): Promise<ListRootsResult> {
    const [wireParams, options] = splitRequestOptions(params)
    return this.request('roots/list', wireParams, options)
  }

  createMessage(
    params: WithRequestOptions<CreateMessageRequest['params']>,
  ): Promise<CreateMessageResult> {
    const [wireParams, options] = splitRequestOptions(params)
    return this.request('sampling/createMessage', wireParams, options)
  }

  _handleNotification(notification: HandleNotification) {
    switch (notification.method) {
      case 'notifications/initialized':
        this.events.emit('initialized')
        break
    }
  }

  /**
   * Resolves the protocol revision that applies to an inbound request.
   *
   * An `initialize` request selects the handshake revision configured on this server;
   * anything else is resolved from the request's own `_meta`
   * (specification/2026-07-28/basic/versioning). When `_meta` carries no protocol version,
   * resolution falls back to the one configured revision that does not require it
   * (`2025-11-25`) -- a revision that requires `_meta` can never be inferred silently.
   */
  #resolveProtocol(request: ClientRequest): ProtocolDefinition {
    if (request.method === 'initialize') {
      const handshake = this.#protocolVersions.find((version) => {
        return isHandshakeRequired(PROTOCOLS[version])
      })
      if (handshake == null) {
        throw new RPCError({
          code: UNSUPPORTED_PROTOCOL_VERSION,
          message: `This server supports ${this.#protocolVersions.join(', ')}`,
          data: { supported: this.#protocolVersions, requested: 'initialize' },
        })
      }
      return PROTOCOLS[handshake]
    }

    const meta = (request.params as Record<string, unknown> | undefined)?._meta as
      | Record<string, unknown>
      | undefined
    const requested = meta?.[META_PROTOCOL_VERSION] as string | undefined

    let protocol: ProtocolDefinition
    if (requested == null) {
      const fallback = this.#protocolVersions.find(
        (version) => !PROTOCOLS[version].requiresRequestMeta,
      )
      if (fallback == null) {
        throw new RPCError({
          code: INVALID_PARAMS,
          message: `Missing "${META_PROTOCOL_VERSION}" in request _meta`,
          data: {
            [ENVELOPE_VIOLATION]: true,
          },
        })
      }
      protocol = PROTOCOLS[fallback]
    } else if (!this.#protocolVersions.includes(requested as ProtocolVersion)) {
      throw new RPCError({
        code: UNSUPPORTED_PROTOCOL_VERSION,
        message: 'Unsupported protocol version',
        // A request that failed the wire schema reaches here unvalidated (`#gateRequest`), so
        // only a string `requested` is echoed back to the peer.
        data:
          typeof requested === 'string'
            ? { supported: this.#protocolVersions, requested }
            : { supported: this.#protocolVersions },
      })
    } else {
      protocol = PROTOCOLS[requested as ProtocolVersion]
    }

    if (protocol.requiresRequestMeta && meta?.[META_CLIENT_CAPABILITIES] == null) {
      throw new RPCError({
        code: INVALID_PARAMS,
        message: `Missing "${META_CLIENT_CAPABILITIES}" in request _meta`,
        data: {
          [ENVELOPE_VIOLATION]: true,
        },
      })
    }
    return protocol
  }

  /**
   * Builds the `ServerClient` a request's handlers see.
   *
   * `createMessage`/`elicit`/`listRoots` are gated individually on whether their own method
   * (`sampling/createMessage`/`elicitation/create`/`roots/list`) is in `protocol.serverMethods`
   * -- the method the call would actually need to send. A revision missing one rejects it with
   * `MRTRNotSupportedError`: there is nothing on the wire to send it as, because that revision
   * replaces server-initiated requests with multi round-trip requests (MRTR, SEP-2322) -- a
   * handler on it reaches the client by suspending (`inputRequired()`) and being re-invoked with
   * `inputResponses`, not by awaiting one of these three. `log` is gated on the independent
   * `isPerRequestLogLevel(protocol)`: when true it scopes emission to the level this request
   * opted into via `_meta`, instead of a standing session level.
   *
   * `2025-11-25` has all three methods in `serverMethods` and `isPerRequestLogLevel` `false`,
   * so this returns the constructor-built, session-scoped `#client` unchanged -- its `log` is
   * `ContextServer.log`, gated by `#clientLoggingLevel` (`logging/setLevel`). Any other
   * combination builds a fresh client per request, so it can close over the request's resolved
   * `logLevel`.
   */
  #createClient(protocol: ProtocolDefinition, logLevel?: LoggingLevel): ServerClient {
    const supportsCreateMessage = protocol.serverMethods.has('sampling/createMessage')
    const supportsElicit = protocol.serverMethods.has('elicitation/create')
    const supportsListRoots = protocol.serverMethods.has('roots/list')
    if (
      supportsCreateMessage &&
      supportsElicit &&
      supportsListRoots &&
      !isPerRequestLogLevel(protocol)
    ) {
      return this.#client
    }
    return {
      createMessage: supportsCreateMessage
        ? this.createMessage.bind(this)
        : () =>
            Promise.reject(
              new MRTRNotSupportedError({ method: 'createMessage', version: protocol.version }),
            ),
      elicit: supportsElicit
        ? this.elicit.bind(this)
        : () =>
            Promise.reject(
              new MRTRNotSupportedError({ method: 'elicit', version: protocol.version }),
            ),
      listRoots: supportsListRoots
        ? this.listRoots.bind(this)
        : () =>
            Promise.reject(
              new MRTRNotSupportedError({ method: 'listRoots', version: protocol.version }),
            ),
      // Delivered only when this request opted in via `_meta`, at or above its level -- but the
      // `log` event is raised either way, so `server.events.on('log')` sees handler logs on
      // every revision.
      log: isPerRequestLogLevel(protocol)
        ? (params: LogParams) => this.#emitLog(params, logLevel)
        : this.log.bind(this),
    }
  }

  /**
   * Decides whether this server serves `request`'s method, before anything reads its params:
   * resolves the revision, then refuses a method that revision (or this server's extension
   * configuration) does not serve with `METHOD_NOT_FOUND`, and an extension method the client did
   * not declare with `MISSING_REQUIRED_CLIENT_CAPABILITY`. `#resolveProtocol`'s own errors pass
   * through. Shared by `_handleRequest` and the RPC layer's `assertMethodServed`, which runs it on
   * a request that failed the wire schema -- so it reads nothing beyond the method and `_meta`.
   */
  #gateRequest(request: ClientRequest): {
    protocol: ProtocolDefinition
    clientCapabilities: ClientCapabilities
  } {
    const unsupported = () =>
      new RPCError({
        code: METHOD_NOT_FOUND,
        message: `Unsupported method: ${request.method}`,
      })
    // Unknown to every revision: no revision to resolve could serve it.
    if (!KNOWN_CLIENT_METHODS.has(request.method)) {
      throw unsupported()
    }
    const protocol = this.#resolveProtocol(request)
    if (!protocol.clientMethods.has(request.method)) {
      throw unsupported()
    }
    const clientCapabilities = this.#clientCapabilitiesFor(request, protocol)
    const definition = extensionForClientMethod(request.method, this.#registry)
    if (definition != null) {
      if (
        !this.#extensions.has(definition.id) ||
        !definition.protocolVersions.has(protocol.version)
      ) {
        throw unsupported()
      }
      // An extension whose clients declare nothing is served to any client once advertised.
      if (definition.clientDeclaration !== 'none') {
        requireExtension(definition, clientCapabilities)
      }
      // A configured extension answers only the methods it has handlers for, never the core.
      const extension = this.#serverExtensions.get(definition.id)
      if (extension != null && this.#handlerFor(extension, request.method) == null) {
        throw unsupported()
      }
    }
    return { protocol, clientCapabilities }
  }

  async _handleRequest(
    request: ClientRequest,
    signal: AbortSignal,
  ): Promise<ServerResult | HeldResponse<ServerResult>> {
    const { protocol, clientCapabilities } = this.#gateRequest(request)
    if (request.method === 'ping') {
      return {}
    }
    const meta = (request.params as Record<string, unknown> | undefined)?._meta as
      | Record<string, unknown>
      | undefined
    // `2025-11-25` has no MRTR, so `inputResponses`/`requestState` are ordinary params there and
    // must not be lifted: a peer is entitled to a tool argument by either name on that revision.
    const { params: liftedParams, lifted } =
      protocol.inputRequestMethods.size > 0 && request.method !== 'tasks/update'
        ? liftRetryParams(request.params)
        : { params: request.params, lifted: {} }
    // `verify` runs before the handler and its refusal must answer the request with -32602
    // rather than throw past this dispatch loop -- but the throw sits outside the `catch` so it
    // is a fresh, unchained error: the hook's own error may carry internals (secrets, stack
    // frames) that must not ride along on `.cause` into a response a peer can read.
    let requestStateError: string | undefined
    let requestState: unknown
    try {
      requestState = resolveRequestState(lifted.requestState, this.#requestState)
    } catch (cause) {
      requestStateError = cause instanceof Error ? cause.message : String(cause)
    }
    if (requestStateError != null) {
      throw new RPCError({
        code: INVALID_PARAMS,
        message: `Invalid requestState: ${requestStateError}`,
      })
    }
    const mrtr: MRTRContext = {
      clientCapabilities,
      inputResponses: lifted.inputResponses,
      requestState,
      mintRequestState: this.#requestState?.mint ?? defaultMintRequestState,
    }
    const liftedRequest = { ...request, params: liftedParams } as ClientRequest
    const client = this.#createClient(protocol, protocol.readRequestMeta(request).logLevel)
    const handlerMeta = (meta ?? {}) as Record<string, JSONValue>
    const auth = this.#authFor(request)
    const result = await withRequestMeta(meta, () => {
      return this.#dispatchRequest(liftedRequest, protocol, client, signal, mrtr, handlerMeta, auth)
    })
    // A held response (`subscriptions/listen` or an extension stream) is already the wrapped
    // terminal (or, more precisely, its `terminal` promise resolves to one): the RPC layer writes it
    // verbatim without wrapping, so it must skip `wrapResult` here -- passing it through
    // `applyCacheHints`/`wrapResult` would stamp a `resultType`/serverInfo a listen terminal must
    // not carry, and wrap an extension terminal twice.
    if (isHeldResponse(result)) {
      return result
    }
    if (isInputRequiredResult(result)) {
      if (protocol.inputRequestMethods.size === 0) {
        throw new RPCError({
          code: INTERNAL_ERROR,
          message: `A handler suspended on protocol version ${protocol.version}, which has no multi round-trip requests`,
        })
      }
      if (!MRTR_METHODS.has(request.method)) {
        throw new RPCError({
          code: INTERNAL_ERROR,
          message: `${request.method} cannot suspend on input`,
        })
      }
      const missing = missingInputCapabilities(result.inputRequests, clientCapabilities)
      if (missing != null) {
        const [key, embedded] = Object.entries(result.inputRequests ?? {}).find(
          ([, value]) => missing[INPUT_REQUEST_CAPABILITIES[value.method]] != null,
        ) as [string, InputRequest]
        throw new RPCError({
          code: MISSING_REQUIRED_CLIENT_CAPABILITY,
          message: new MissingRequiredClientCapabilityError({
            key,
            method: embedded.method,
            requiredCapabilities: missing,
          }).message,
          data: { requiredCapabilities: missing },
        })
      }
      // Deliberately not through `applyCacheHints`: a suspension is not an answer, so there is
      // nothing to cache and a `ttlMs` on it would tell the client to reuse a half-finished call.
      return protocol.wrapResult(result as unknown as Record<string, unknown>, {
        serverInfo: this.#serverInfo,
      }) as ServerResult
    }
    if (isCreateTaskResult(result)) {
      if (
        request.method !== 'tools/call' ||
        protocol.version !== '2026-07-28' ||
        this.#tasks == null ||
        readExtension(clientCapabilities, TASKS) == null
      ) {
        throw new RPCError({ code: INTERNAL_ERROR, message: 'Task result without task context' })
      }
      return protocol.wrapResult(result as unknown as Record<string, unknown>, {
        serverInfo: this.#serverInfo,
      }) as ServerResult
    }
    return this.#wrapResult(request, protocol, result as Record<string, unknown>)
  }

  /** Wraps a result body: cache hints when the revision requires them, then the envelope. */
  #wrapResult(
    request: ClientRequest,
    protocol: ProtocolDefinition,
    result: Record<string, unknown>,
  ): ServerResult {
    const body = protocol.requiresCacheHints
      ? applyCacheHints(request.method, result, this.#cacheFor(request), this.#extensionMethods)
      : result
    return protocol.wrapResult(body, { serverInfo: this.#serverInfo }) as ServerResult
  }

  /**
   * An extension's cache hints take precedence over the server's for its requests. An unset field
   * falls back to the server's.
   */
  #cacheFor(request: ClientRequest): CacheHints | undefined {
    const extension = this.#extensionFor(request)
    if (extension != null) {
      return {
        ttlMs: extension.cache?.ttlMs ?? this.#cache?.ttlMs,
        cacheScope: extension.cache?.cacheScope ?? this.#cache?.cacheScope,
      }
    }
    return this.#cache
  }

  #clientCapabilitiesFor(request: ClientRequest, protocol: ProtocolDefinition): ClientCapabilities {
    return protocol.requiresRequestMeta
      ? (protocol.readRequestMeta(request).clientCapabilities ?? {})
      : (this.#clientInitialize?.capabilities ?? {})
  }

  #capabilitiesFor(version: ProtocolVersion): ServerCapabilities {
    const { extensions: _omit, ...rest } = this.#capabilities
    const enabled = new Map(
      Array.from(this.#extensions.values(), ({ definition, settings }) => [definition, settings]),
    )
    const extensions = extensionsFor(enabled, version)
    return extensions == null ? rest : { ...rest, extensions }
  }

  #authFor(request: ClientRequest): RequestAuth | undefined {
    const id = (request as { id?: unknown }).id
    if (this.#resolveAuth == null || (typeof id !== 'string' && typeof id !== 'number')) {
      return this.#auth
    }
    return toRequestAuth(this.#resolveAuth(id)) ?? this.#auth
  }

  async #dispatchRequest(
    request: ClientRequest,
    protocol: ProtocolDefinition,
    client: ServerClient,
    signal: AbortSignal,
    mrtr: MRTRContext,
    meta: Record<string, JSONValue>,
    auth: RequestAuth | undefined,
  ): Promise<ServerResult | InputRequiredResult | CreateTaskResult | HeldResponse<ServerResult>> {
    // Scopes bind only callers with auth: a transport without any (stdio) has no token to check.
    if (auth != null) {
      const required = this.requiredScopes(request)
      const missing = missingScopes(required, auth.scopes)
      if (missing.length > 0) {
        const { name, uri } = (request.params ?? {}) as { name?: unknown; uri?: unknown }
        const target = name ?? uri
        throw new RPCError({
          code: INVALID_REQUEST,
          message: `Insufficient scope for ${request.method}${target == null ? '' : ` ${String(target)}`}: requires ${missing.join(' ')}`,
          data: { error: INSUFFICIENT_SCOPE, scopes: required },
        })
      }
    }
    const handled = await this.#dispatchExtension(
      request,
      protocol,
      client,
      signal,
      mrtr,
      meta,
      auth,
    )
    if (handled !== NOT_HANDLED) {
      return handled as ServerResult
    }
    switch (request.method) {
      case 'completion/complete':
        if (this.#completeHandler == null) {
          break
        }
        return await this.#completeHandler({
          client,
          params: request.params,
          signal,
          meta,
          auth,
          ...mrtr,
        })
      case 'initialize': {
        this.#clientInitialize = request.params
        this.events.emit('initialize', request.params)
        return {
          capabilities: this.#capabilitiesFor(protocol.version),
          protocolVersion: protocol.version,
          serverInfo: this.#serverInfo,
        } satisfies InitializeResult
      }
      case 'logging/setLevel':
        this.#clientLoggingLevel = request.params.level
        return {}
      case 'prompts/get':
        return await this.#getPrompt(request, client, signal, mrtr, meta, auth)
      case 'prompts/list':
        return { prompts: this.#promptsList, ...this.#cache }
      case 'resources/list':
        if (this.#resources == null) {
          break
        }
        return this.#resources.list({
          client,
          params: request.params,
          signal,
          meta,
          auth,
          ...mrtr,
        })
      case 'resources/read':
        if (this.#resources == null) {
          break
        }
        return this.#resources.read({
          client,
          params: request.params,
          signal,
          meta,
          auth,
          ...mrtr,
        })
      case 'resources/templates/list':
        if (this.#resources == null) {
          break
        }
        return this.#resources.listTemplates({
          client,
          params: request.params,
          signal,
          meta,
          auth,
          ...mrtr,
        })
      case 'server/discover':
        return buildDiscoverResult({
          capabilities: this.#capabilitiesFor('2026-07-28'),
          protocolVersions: this.#protocolVersions,
        })
      case 'subscriptions/listen':
        if (this.#subscriptionHub == null) {
          break
        }
        if (request.params.notifications.taskIds !== undefined) {
          if (this.#tasks == null) break
          requireExtension(TASKS, mrtr.clientCapabilities)
        }
        return this.#listen(request as SubscriptionsListenRequest, protocol, signal, auth)
      case 'tasks/get':
        if (this.#tasks == null) break
        return {
          ...(await this.#tasks.get(request.params.taskId, toTaskOwner(auth))),
          resultType: 'complete',
        }
      case 'tasks/update':
        if (this.#tasks == null) break
        await this.#tasks.update(
          request.params.taskId,
          request.params.inputResponses,
          toTaskOwner(auth),
        )
        return { resultType: 'complete' }
      case 'tasks/cancel':
        if (this.#tasks == null) break
        await this.#tasks.cancel(request.params.taskId, toTaskOwner(auth))
        return { resultType: 'complete' }
      case 'tools/call':
        return await this.#callTool(request, protocol, client, signal, mrtr, meta, auth)
      case 'tools/list':
        return { tools: this.#toolsList, ...this.#cache }
    }
    throw new RPCError({ code: METHOD_NOT_FOUND, message: `Unsupported method: ${request.method}` })
  }

  /**
   * Answers a request from the configured extensions, ahead of the core `switch`: an extension
   * method by its handler (`_handleRequest` already refused one without), a `resources/read` by the
   * first provider owning the URI, and, when an extension declared `resources: {}` for a server
   * without its own `resources`, the empty list pages and `Resource not found`.
   */
  async #dispatchExtension(
    request: ClientRequest,
    protocol: ProtocolDefinition,
    client: ServerClient,
    signal: AbortSignal,
    mrtr: MRTRContext,
    meta: Record<string, JSONValue>,
    auth: RequestAuth | undefined,
  ): Promise<unknown> {
    const extension = this.#extensionFor(request)
    const handler = extension == null ? undefined : this.#handlerFor(extension, request.method)
    if (extension != null && handler != null) {
      let opened: OpenedExtensionStream | undefined
      // Set once the handler returned or threw: a stream opened later would be held by no one.
      let settled = false
      const stream = (options?: ExtensionStreamOptions) => {
        if (extension.streaming?.includes(request.method) !== true) {
          throw new TypeError(`${request.method} is not a streaming method of its extension`)
        }
        if (settled) {
          throw new TypeError(`${request.method} cannot open its stream after its handler returned`)
        }
        if (opened != null) {
          throw new TypeError(`${request.method} already opened its stream`)
        }
        opened = this.#openStream(request, protocol, signal, options)
        return opened.stream
      }
      let result: unknown
      try {
        result = await handler({
          client,
          params: (request.params ?? {}) as Record<string, unknown>,
          signal,
          meta,
          auth,
          stream,
          ...mrtr,
        })
      } catch (cause) {
        settled = true
        // Read through a cast: TypeScript narrows `opened` to `undefined` across the closure.
        ;(opened as OpenedExtensionStream | undefined)?.discard(cause)
        throw cause
      }
      settled = true
      const openedStream = opened as OpenedExtensionStream | undefined
      return openedStream == null ? result : openedStream.returned(result)
    }
    if (request.method === 'resources/read' && extension?.resources != null) {
      return { contents: [extension.resources.read(request.params.uri)] }
    }
    if (this.#resources != null || !this.#extensionResources) return NOT_HANDLED
    switch (request.method) {
      case 'resources/list':
        return { resources: [] }
      case 'resources/templates/list':
        return { resourceTemplates: [] }
      case 'resources/read':
        throw new RPCError({
          code: INVALID_PARAMS,
          message: `Resource not found: ${request.params.uri}`,
        })
      default:
        return NOT_HANDLED
    }
  }

  /** The extension's own handler for `method`; a key set to `undefined` counts as none. */
  #handlerFor(extension: ServerExtension, method: string): ExtensionMethodHandler | undefined {
    if (!Object.hasOwn(extension.handlers, method)) return undefined
    const handler = extension.handlers[method]
    return typeof handler === 'function' ? handler : undefined
  }

  async #callTool(
    request: CallToolRequest,
    protocol: ProtocolDefinition,
    client: ServerClient,
    signal: AbortSignal,
    mrtr: MRTRContext,
    meta: Record<string, JSONValue>,
    auth: RequestAuth | undefined,
  ): Promise<CallToolResult | InputRequiredResult | CreateTaskResult> {
    const name = request.params.name
    const tool = Object.hasOwn(this.#tools, name) ? this.#tools[name] : undefined
    if (tool == null) {
      // "Errors in finding the tool" are MCP protocol errors, per the spec.
      throw new RPCError({ code: INVALID_PARAMS, message: `Tool ${name} not found` })
    }
    const clientCapabilities = mrtr.clientCapabilities
    const tasks = this.#tasks
    const task: TaskContext | undefined =
      protocol.version === '2026-07-28' &&
      tasks != null &&
      readExtension(clientCapabilities, TASKS) != null
        ? {
            run: (work, options) =>
              tasks.create({
                toolName: name,
                tool,
                clientCapabilities,
                owner: toTaskOwner(auth),
                requestMeta: meta,
                work,
                ...options,
              }),
          }
        : undefined
    const progressToken = request.params._meta?.progressToken
    const progress =
      progressToken == null
        ? undefined
        : (params: { progress: number; total?: number; message?: string }) => {
            void this.notify('progress', { ...params, progressToken }).catch(() => {})
          }
    let outcome: { result: CallToolResult } | { error: unknown }
    try {
      const result = await tool.handler({
        // The wire calls it `arguments` (MCP `tools/call`); handlers receive it as `input`,
        // the thing the tool's `inputSchema` describes.
        input: request.params.arguments ?? {},
        client,
        meta,
        auth,
        progress,
        signal,
        ...(task == null ? {} : { task }),
        ...mrtr,
      })
      if (isInputRequiredResult(result)) {
        return result
      }
      if (isCreateTaskResult(result)) {
        return result
      }
      outcome = { result }
    } catch (cause) {
      if (signal.aborted) {
        throw cause
      }
      outcome = { error: cause }
    }
    const settled = settleToolOutcome(tool, outcome)
    if ('error' in settled) {
      throw new RPCError(settled.error)
    }
    return settled.result
  }

  async #getPrompt(
    request: GetPromptRequest,
    client: ServerClient,
    signal: AbortSignal,
    mrtr: MRTRContext,
    meta: Record<string, JSONValue>,
    auth: RequestAuth | undefined,
  ): Promise<GetPromptResult | InputRequiredResult> {
    const name = request.params.name
    const handler = Object.hasOwn(this.#promptHandlers, name)
      ? this.#promptHandlers[name]
      : undefined
    if (handler == null) {
      throw new RPCError({ code: INVALID_PARAMS, message: `Prompt ${name} not found` })
    }
    return await handler({
      input: request.params.arguments,
      client,
      signal,
      meta,
      auth,
      ...mrtr,
    })
  }

  /**
   * The listen filter this server serves. A key a registry extension declares in
   * `listenFilterKeys` is kept only when an extension configured on this server adds it; every
   * other key passes verbatim.
   */
  #servedFilter(filter: SubscriptionFilter): SubscriptionFilter {
    const served: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(filter)) {
      if (!this.#extensionFilterKeys.has(key) || this.#listenFilterKeys.has(key)) {
        served[key] = value
      }
    }
    return served as SubscriptionFilter
  }

  /**
   * Serves one `subscriptions/listen` request (SEP-1391). Returns a held response: no result body
   * is written now -- the stream stays open, the acknowledgement is the first frame on it, and the
   * terminal result is written only on graceful teardown.
   *
   * Ack-first: the `notifications/subscriptions/acknowledged` frame is *written* (awaited) before
   * the entry is registered with the hub, so a producer event can never target a stream the
   * client has not yet seen acknowledged.
   */
  async #listen(
    request: SubscriptionsListenRequest,
    protocol: ProtocolDefinition,
    signal: AbortSignal,
    auth: RequestAuth | undefined,
  ): Promise<HeldResponse<ServerResult>> {
    // Non-null: the dispatch case only reaches here with a hub configured.
    const hub = this.#subscriptionHub as SubscriptionHub
    const id = request.id
    const filter = this.#servedFilter(request.params.notifications)
    const acceptedTaskIDs =
      filter.taskIds === undefined
        ? undefined
        : await hub.acceptTaskIDs(filter.taskIds, toTaskOwner(auth))
    const acceptedFilter =
      acceptedTaskIDs === undefined ? filter : { ...filter, taskIds: acceptedTaskIDs }

    let handle: SubscriptionHandle | undefined
    // The abrupt teardown path, shared by backpressure/write failure (`onFailure`) and request
    // abort/cancel (`signal`): unregister from the hub and reject the held terminal so the request
    // settles with no terminal result written. Idempotent via the hub handle + deferred.
    const stream: HeldStream = new HeldStream({
      id,
      protocol,
      write: (message) => this._write(message),
      holdResponse: (params) => this._holdResponse(params),
      onFailure: (error) => stream.teardown(error),
      // Fires only on writer failure (backpressure/write rejection), never on request-abort.
      onSinkClose: () => this.#closeBorrowedExchange(),
      onTeardown: (reason) => handle?.close(reason),
    })

    // Ack-first: resolves only after the acknowledgement is written. A rejection here (the write
    // failed, or the request was aborted mid-write) throws out of `#listen`, so the listen request
    // answers with an error response and no entry is ever registered.
    // The acknowledged notification lives only in the `2026-07-28` revision union, not the
    // cross-revision aggregate `ServerNotification` the writer is typed against; the cast bridges
    // that. The wire schema for the revision this listen resolved to admits it.
    await stream.enqueue({
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: { notifications: acceptedFilter },
    } as unknown as ServerNotification)

    // Build the held response before registering, so `held.written` exists before the entry can be
    // completed (avoids a race with `#holdRequest`, which runs only after `#listen` returns).
    const held = stream.hold()

    handle = hub.register({
      connectionID: this.#connectionID,
      subscriptionID: id,
      filter,
      acceptedTaskIDs,
      auth: toTaskOwner(auth),
      expiresAt: auth?.expiresAt,
      expire: () => {
        const reason = new Error('Listen authentication expired')
        stream.abort(reason)
        stream.teardown(reason)
        this.#closeBorrowedExchange()
      },
      deliver: (notification) => stream.enqueue(notification),
      // Graceful teardown: resolve the terminal (only `result._meta[subscriptionId]`, no
      // `resultType`), then await its write so `endAllGracefully()` never reports completion before
      // the result reaches the wire. Bounded by the RPC disposal deadline.
      complete: () => stream.complete({ _meta: { [META_SUBSCRIPTION_ID]: id } } as ServerResult),
    })

    // Request abort (a client `notifications/cancelled`, or `dispose`'s `abortAll`) routes to the
    // same abrupt teardown. On graceful dispose the terminal is already resolved by `complete()`,
    // so this is a no-op. An abort that already fired during the `enqueue(ack)` await is caught too:
    // without it the entry just registered would stay registered, silently delivering to a request
    // the client already cancelled.
    stream.bindSignal(signal)

    return held
  }

  /**
   * On an explicit `dispose()`, before the transport closes: end every open extension stream like
   * its `close()`, and, if this server owns its subscription hub, resolve every held
   * `subscriptions/listen` terminal (their writes are then awaited by the RPC layer's held-response
   * flush) and release the hub. A borrower leaves the hub alone -- its owner drives graceful
   * teardown of listen streams.
   */
  async _beforeTransportClose(_reason: Error): Promise<void> {
    const ownedHub = this.#ownsHub ? this.#subscriptionHub : undefined
    await Promise.all([
      ...Array.from(this.#openStreams, (end) => end()),
      ownedHub?.endAllGracefully(),
    ])
    await ownedHub?.dispose()
  }

  /**
   * A borrower's wire is one throwaway exchange, so dispose it (closing the transport finishes the
   * exchange); an owner shares its wire across exchanges, so keep it open. A server marked by
   * {@link _markSingleExchange} is disposed the same way.
   */
  #closeBorrowedExchange(): void {
    if (this.#singleExchange || (this.#subscriptionHub != null && !this.#ownsHub)) {
      void this.dispose()
    }
  }

  /** Opens the held stream of an extension request; see `ExtensionHandlerRequest.stream`. */
  #openStream(
    request: ClientRequest,
    protocol: ProtocolDefinition,
    signal: AbortSignal,
    options: ExtensionStreamOptions | undefined,
  ): OpenedExtensionStream {
    return openExtensionStream({
      id: (request as { id: RequestID }).id,
      method: request.method,
      protocol,
      signal,
      options,
      write: (message) => this._write(message),
      writeResponse: (response) => this._writeResponse(response),
      holdResponse: (params) => this._holdResponse(params),
      wrapResult: (body) => this.#wrapResult(request, protocol, body),
      onSinkClose: () => this.#closeBorrowedExchange(),
      register: (end) => {
        this.#openStreams.add(end)
        return () => this.#openStreams.delete(end)
      },
    })
  }
}
