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

const validateClientMessage = createValidator<Schema, ClientMessage>({
  anyOf: PROTOCOL_VERSIONS.map((version) => PROTOCOLS[version].clientMessage),
} as Schema)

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

const NOT_HANDLED: unique symbol = Symbol('not handled')

export type CacheHints = {
  cacheScope?: 'public' | 'private'
  ttlMs?: number
}

export type ServerConfig = {
  name: string
  version: string
  protocolVersions: Array<ProtocolVersion>
  cache?: CacheHints
  requestState?: RequestStateHooks
  complete?: CompleteHandler
  prompts?: PromptDefinitions
  resources?: ResourceDefinitions
  tools?: ToolDefinitions
  tasks?: TaskManager
  extensions?: ReadonlyArray<ServerExtension>
  oauthClientCredentials?: boolean
  /** @internal */
  _extensions?: ReadonlyArray<{
    definition: ExtensionDefinition
    settings?: Record<string, unknown>
  }>
  /** @internal */
  _registry?: ReadonlyArray<ExtensionDefinition>
  subscriptions?: boolean
}

export type ServerParams = ServerConfig & {
  transport: ServerTransport
  auth?: ServerAuth
  resolveAuth?: ResolveAuth
  subscriptionHub?: SubscriptionHub
  connectionID?: string
  maxConcurrentRequests?: number
  maxQueuedRequests?: number
  onError?: (error: Error) => void
}

export type ServerEvents = {
  initialize: ClientInitialize
  initialized: undefined
  log: Log
  resourceUpdated: { uri: string }
  resourcesListChanged: undefined
  promptsListChanged: undefined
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
  SendResult: ServerResult | HeldResponse<ServerResult>
}

let nextConnectionID = 0

type DispatchRequestParams<Request = ClientRequest> = {
  request: Request
  protocol: ProtocolDefinition
  client: ServerClient
  signal: AbortSignal
  mrtr: MRTRContext
  meta: Record<string, JSONValue>
  auth: RequestAuth | undefined
}

type DispatchExtensionParams = DispatchRequestParams

type CallToolParams = DispatchRequestParams<CallToolRequest>

type GetPromptParams = {
  request: GetPromptRequest
  client: ServerClient
  signal: AbortSignal
  mrtr: MRTRContext
  meta: Record<string, JSONValue>
  auth: RequestAuth | undefined
}

type ListenParams = {
  request: SubscriptionsListenRequest
  protocol: ProtocolDefinition
  signal: AbortSignal
  auth: RequestAuth | undefined
}

type OpenStreamParams = {
  request: ClientRequest
  protocol: ProtocolDefinition
  signal: AbortSignal
  options: ExtensionStreamOptions | undefined
}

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
  #extensions = new Map<
    string,
    { definition: ExtensionDefinition; settings: Record<string, unknown> }
  >()
  #serverExtensions = new Map<string, ServerExtension>()
  #extensionMethods = new Set<string>()
  #streamingMethods = new Set<string>()
  #extensionFilterKeys = new Set<string>()
  #listenFilterKeys = new Set<string>()
  #extensionResources = false
  #registry: ReadonlyArray<ExtensionDefinition>
  #auth?: RequestAuth
  #resolveAuth?: ResolveAuth
  #connectionID: string
  #subscriptionHub?: SubscriptionHub
  #ownsHub = false
  #singleExchange = false
  #openStreams = new Set<() => Promise<void>>()

  constructor(params: ServerParams) {
    super({
      transport: params.transport,
      validateMessageIn: validateClientMessage,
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
    const requestState =
      params.requestState == null ? undefined : Object.freeze({ ...params.requestState })
    if (requestState?.verify != null && requestState.mint == null) {
      throw new Error(
        'requestState.verify is configured without requestState.mint: pass a matching `mint` (or drop `verify`)',
      )
    }
    this.#requestState = requestState
    this.#serverInfo = { name: params.name, version: params.version }

    this.#capabilities.logging = {}
    if (params.complete != null) {
      this.#capabilities.completions = {}
    }

    for (const [name, prompt] of Object.entries(params.prompts ?? {})) {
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
      this.#capabilities.resources = {}
    }

    if (params.subscriptions === true && params.subscriptionHub != null) {
      throw new Error(
        'Pass either `subscriptions: true` (own a hub) or `subscriptionHub` (borrow one), not both',
      )
    }
    this.#connectionID = params.connectionID ?? `context-server-${nextConnectionID++}`
    if (params.subscriptions === true) {
      this.#subscriptionHub = createSubscriptionHub({
        events: this.events,
        tasks: this.#tasks,
        extensions: params.extensions,
      })
      this.#ownsHub = true
    } else if (params.subscriptionHub != null) {
      this.#subscriptionHub = params.subscriptionHub
    }
    if (this.#resources != null && this.#subscriptionHub != null) {
      ;(this.#capabilities.resources as { listChanged: boolean; subscribe?: boolean }).subscribe =
        true
    }

    for (const [name, tool] of Object.entries(params.tools ?? {})) {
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

  /** @internal */
  _markSingleExchange(): void {
    this.#singleExchange = true
  }

  #enableExtension(definition: ExtensionDefinition, settings?: Record<string, unknown>): void {
    this.#extensions.set(definition.id, {
      definition,
      settings: declareExtension(definition, settings),
    })
  }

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

  toolInputSchema(name: string): Tool['inputSchema'] | undefined {
    return Object.hasOwn(this.#tools, name) ? this.#tools[name]?.inputSchema : undefined
  }

  get clientInitialize(): ClientInitialize | undefined {
    return this.#clientInitialize
  }

  log(params: LogParams) {
    this.#emitLog(params, this.#clientLoggingLevel)
  }

  #emitLog(params: LogParams, level?: LoggingLevel): void {
    this.events.fire('log', params)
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
        this.events.fire('initialized')
        break
      default:
        break
    }
  }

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
      log: isPerRequestLogLevel(protocol)
        ? (params: LogParams) => this.#emitLog(params, logLevel)
        : this.log.bind(this),
    }
  }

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
      if (definition.clientDeclaration !== 'none') {
        requireExtension(definition, clientCapabilities)
      }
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
    const { params: liftedParams, lifted } =
      protocol.inputRequestMethods.size > 0 && request.method !== 'tasks/update'
        ? liftRetryParams(request.params)
        : { params: request.params, lifted: {} }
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
      return this.#dispatchRequest({
        request: liftedRequest,
        protocol,
        client,
        signal,
        mrtr,
        meta: handlerMeta,
        auth,
      })
    })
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
      ? applyCacheHints({
          method: request.method,
          result,
          hints: this.#cacheFor(request),
          extraMethods: this.#extensionMethods,
        })
      : result
    return protocol.wrapResult(body, { serverInfo: this.#serverInfo }) as ServerResult
  }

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

  async #dispatchRequest({
    request,
    protocol,
    client,
    signal,
    mrtr,
    meta,
    auth,
  }: DispatchRequestParams): Promise<
    ServerResult | InputRequiredResult | CreateTaskResult | HeldResponse<ServerResult>
  > {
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
    const handled = await this.#dispatchExtension({
      request,
      protocol,
      client,
      signal,
      mrtr,
      meta,
      auth,
    })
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
        this.events.fire('initialize', request.params)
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
        return await this.#getPrompt({ request, client, signal, mrtr, meta, auth })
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
        return this.#listen({
          request: request as SubscriptionsListenRequest,
          protocol,
          signal,
          auth,
        })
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
        return await this.#callTool({ request, protocol, client, signal, mrtr, meta, auth })
      case 'tools/list':
        return { tools: this.#toolsList, ...this.#cache }
      default:
        break
    }
    throw new RPCError({ code: METHOD_NOT_FOUND, message: `Unsupported method: ${request.method}` })
  }

  async #dispatchExtension({
    request,
    protocol,
    client,
    signal,
    mrtr,
    meta,
    auth,
  }: DispatchExtensionParams): Promise<unknown> {
    const extension = this.#extensionFor(request)
    const handler = extension == null ? undefined : this.#handlerFor(extension, request.method)
    if (extension != null && handler != null) {
      let opened: OpenedExtensionStream | undefined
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
        opened = this.#openStream({ request, protocol, signal, options })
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

  #handlerFor(extension: ServerExtension, method: string): ExtensionMethodHandler | undefined {
    if (!Object.hasOwn(extension.handlers, method)) return undefined
    const handler = extension.handlers[method]
    return typeof handler === 'function' ? handler : undefined
  }

  async #callTool({
    request,
    protocol,
    client,
    signal,
    mrtr,
    meta,
    auth,
  }: CallToolParams): Promise<CallToolResult | InputRequiredResult | CreateTaskResult> {
    const name = request.params.name
    const tool = Object.hasOwn(this.#tools, name) ? this.#tools[name] : undefined
    if (tool == null) {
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

  async #getPrompt({
    request,
    client,
    signal,
    mrtr,
    meta,
    auth,
  }: GetPromptParams): Promise<GetPromptResult | InputRequiredResult> {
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

  #servedFilter(filter: SubscriptionFilter): SubscriptionFilter {
    const served: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(filter)) {
      if (!this.#extensionFilterKeys.has(key) || this.#listenFilterKeys.has(key)) {
        served[key] = value
      }
    }
    return served as SubscriptionFilter
  }

  async #listen({
    request,
    protocol,
    signal,
    auth,
  }: ListenParams): Promise<HeldResponse<ServerResult>> {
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
    const stream: HeldStream = new HeldStream({
      id,
      protocol,
      write: (message) => this._write(message),
      holdResponse: (params) => this._holdResponse(params),
      onFailure: (error) => stream.teardown(error),
      onSinkClose: () => this.#closeBorrowedExchange(),
      onTeardown: (reason) => handle?.close(reason),
    })

    await stream.enqueue({
      jsonrpc: '2.0',
      method: 'notifications/subscriptions/acknowledged',
      params: { notifications: acceptedFilter },
    } as unknown as ServerNotification)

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
      complete: () => stream.complete({ _meta: { [META_SUBSCRIPTION_ID]: id } } as ServerResult),
    })

    stream.bindSignal(signal)

    return held
  }

  async _beforeTransportClose(_reason: Error): Promise<void> {
    const ownedHub = this.#ownsHub ? this.#subscriptionHub : undefined
    await Promise.all([
      ...Array.from(this.#openStreams, (end) => end()),
      ownedHub?.endAllGracefully(),
    ])
    await ownedHub?.dispose()
  }

  #closeBorrowedExchange(): void {
    if (this.#singleExchange || (this.#subscriptionHub != null && !this.#ownsHub)) {
      void this.dispose()
    }
  }

  #openStream({ request, protocol, signal, options }: OpenStreamParams): OpenedExtensionStream {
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
