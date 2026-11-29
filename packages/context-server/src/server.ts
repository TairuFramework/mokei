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
 * Accepts any shape known to any revision, not just the configured ones, so an unsupported request
 * (e.g. `ping` on a `2026-07-28`-only server) fails semantically (`METHOD_NOT_FOUND`), not as
 * `INVALID_REQUEST`. `#gateRequest` (via `assertMethodServed`) classifies rejections: unserved
 * method `METHOD_NOT_FOUND`, else `INVALID_PARAMS`; only a bad envelope stays `INVALID_REQUEST`.
 */
const validateClientMessage = createValidator<Schema, ClientMessage>({
  anyOf: PROTOCOL_VERSIONS.map((version) => PROTOCOLS[version].clientMessage),
} as Schema)

/** Methods any registered revision defines. */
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
   * Extensions served, matched to the registry by `definition.id` (unique, and distinct from the
   * server's own).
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
   * Creates and owns a {@link SubscriptionHub} for `subscriptions/listen` (SEP-1391). Exclusive
   * with `subscriptionHub`.
   */
  subscriptions?: boolean
}

export type ServerParams = ServerConfig & {
  transport: ServerTransport
  /** Verified identity for every request this server handles, unless {@link resolveAuth}
   * answers for a request first. */
  auth?: ServerAuth
  /**
   * Per-request auth by JSON-RPC id, for transports multiplexing tokens onto one server (HTTP
   * sessions); `undefined` falls back to {@link auth}.
   */
  resolveAuth?: ResolveAuth
  /**
   * Borrows an externally-owned {@link SubscriptionHub} (stateless HTTP); never re-subscribes or
   * disposes it. Advertises like `subscriptions: true`.
   */
  subscriptionHub?: SubscriptionHub
  /**
   * Connection id inside a shared hub, keeping reused JSON-RPC ids distinct. Defaults to a
   * process-unique value.
   */
  connectionID?: string
  /** Request handlers allowed to run at once (default 100). */
  maxConcurrentRequests?: number
  /** Requests allowed to wait for a slot before further requests are refused (default 1000). */
  maxQueuedRequests?: number
  /**
   * Called for unvalidatable/unroutable inbound frames and failed request handlers; without it they
   * vanish silently.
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

/** Process-unique connection id; a counter, not `crypto`, to stay RN-safe. */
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
  #streamingMethods = new Set<string>()
  /** Listen filter keys declared by the registry's extensions. */
  #extensionFilterKeys = new Set<string>()
  /** Listen filter keys the configured extensions add. */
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
  #openStreams = new Set<() => Promise<void>>()

  constructor(params: ServerParams) {
    super({
      transport: params.transport,
      validateMessageIn: validateClientMessage,
      // Same gate as a valid request: one answer to "is this method served".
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
    // `verify` without `mint` silently breaks every MRTR flow on its second round (default
    // `JSON.stringify` mint output is not what `verify` accepts). `mint` alone is fine (raw
    // passthrough).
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
      // A borrowed hub is its creator's to attach.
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

  /** @internal */
  get _streamingMethods(): ReadonlySet<string> {
    return this.#streamingMethods
  }

  /**
   * Marks this wire as one throwaway exchange, like a borrower's (HTTP per-POST server of a
   * streaming method, possibly with no hub): an abrupt stream end disposes the server.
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
   * OAuth scopes beyond server-wide ones (tool, prompt, resources or extension). Reads only
   * `method`, `params.name`/`params.uri`, so transports can check before dispatch.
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
   * The configured extension answering this request (by method, or first provider owning the
   * `resources/read` URI).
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
   * The `inputSchema` of tool `name`, or `undefined`; HTTP checks its `x-mcp-header` annotations.
   */
  toolInputSchema(name: string): Tool['inputSchema'] | undefined {
    return Object.hasOwn(this.#tools, name) ? this.#tools[name]?.inputSchema : undefined
  }

  get clientInitialize(): ClientInitialize | undefined {
    return this.#clientInitialize
  }

  /** Session-scoped log, delivered per `logging/setLevel` (`2025-11-25`). */
  log(params: LogParams) {
    this.#emitLog(params, this.#clientLoggingLevel)
  }

  /**
   * Raises the `log` event, and writes `notifications/message` when `level` admits it. Not an
   * `events.on('log')` bridge: that would double-write on a server serving both revisions.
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
   * Resolves the revision: `initialize` uses the handshake revision, else `_meta`; with no version,
   * the configured revision not requiring `_meta` (`2025-11-25`).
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
        // Reached unvalidated via `#gateRequest`: echo `requested` only when a string.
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
   * Builds the `ServerClient` a request's handlers see. `createMessage`/`elicit`/`listRoots` throw
   * `MRTRNotSupportedError` when the revision lacks their method (it uses MRTR, SEP-2322); `log`
   * follows `isPerRequestLogLevel`. `2025-11-25` reuses the session-scoped `#client`.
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
   * Refuses a method not served (`METHOD_NOT_FOUND`) or an undeclared extension method
   * (`MISSING_REQUIRED_CLIENT_CAPABILITY`). Also runs on requests that failed the wire schema, so
   * it must read nothing beyond the method and `_meta`.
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
    // `verify` refusal answers -32602. The throw sits outside the `catch` so it is a fresh,
    // unchained error: the hook's error may carry internals that must not ride `.cause` to the
    // peer.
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
    // A held response's terminal is already wrapped and written verbatim: skip `wrapResult`, which
    // would stamp a `resultType`/serverInfo a listen terminal must not carry (and double-wrap).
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

  /** An extension's cache hints override the server's per field. */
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
   * Answers from configured extensions ahead of the core `switch`: method handler, or first
   * provider owning the `resources/read` URI.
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
      // A stream opened after the handler settled would be held by no one.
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
        // Cast: TypeScript narrows `opened` to `undefined` across the closure.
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

  /** Drops registry-declared filter keys no extension configured on this server adds. */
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
   * Serves `subscriptions/listen` (SEP-1391) as a held response. Ack-first: the acknowledged frame
   * is written before hub registration, so no event targets an unacknowledged stream.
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
    // Abrupt teardown for writer failure and request abort: unregister, reject the held terminal.
    const stream: HeldStream = new HeldStream({
      id,
      protocol,
      write: (message) => this._write(message),
      holdResponse: (params) => this._holdResponse(params),
      onFailure: (error) => stream.teardown(error),
      // Writer failure only, never request-abort.
      onSinkClose: () => this.#closeBorrowedExchange(),
      onTeardown: (reason) => handle?.close(reason),
    })

    // A rejection (write failed or aborted) throws out of `#listen`: error response, no entry
    // registered. Cast: the acknowledged notification is only in the `2026-07-28` union, not the
    // aggregate `ServerNotification`.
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

    // Abort routes to the same abrupt teardown (no-op after graceful `complete()`). Also catches an
    // abort fired during the `enqueue(ack)` await, which would leave the entry registered.
    stream.bindSignal(signal)

    return held
  }

  /**
   * On explicit `dispose()`, before the transport closes: end open extension streams, and if
   * this server owns its hub, resolve held listen terminals and release it.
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
   * A borrower's (or `_markSingleExchange`d) wire is one throwaway exchange: dispose to finish it.
   * An owner shares its wire across exchanges: keep it open.
   */
  #closeBorrowedExchange(): void {
    if (this.#singleExchange || (this.#subscriptionHub != null && !this.#ownsHub)) {
      void this.dispose()
    }
  }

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
