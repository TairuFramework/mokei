import type {
  CallToolRequest,
  CallToolResult,
  ClientCapabilities,
  ClientMessage,
  ClientNotifications,
  ClientRequests,
  ClientResult,
  CompleteRequest,
  CompleteResult,
  CreateTaskResult,
  DetailedTask,
  DiscoverResult,
  ExtensionDefinition,
  GetPromptRequest,
  GetPromptResult,
  Implementation,
  InitializeRequest,
  InitializeResult,
  InputRequiredResult,
  InputResponse,
  ListPromptsRequest,
  ListPromptsResult,
  ListResourcesRequest,
  ListResourcesResult,
  ListResourceTemplatesRequest,
  ListResourceTemplatesResult,
  ListToolsRequest,
  ListToolsResult,
  Log,
  LoggingLevel,
  ProgressNotification,
  ProtocolDefinition,
  ProtocolVersion,
  ReadResourceRequest,
  ReadResourceResult,
  RequestID,
  Response,
  Result,
  Root,
  ServerCapabilities,
  ServerMessage,
  ServerNotification,
  ServerRequest,
  SetLevelRequest,
  SubscriptionFilter,
  TasksAcknowledgement,
  TasksGetResult,
} from '@mokei/context-protocol'
import {
  declareExtension,
  EXTENSIONS,
  extensionForClientMethod,
  extensionsFor,
  INPUT_REQUEST_CAPABILITIES,
  INVALID_REQUEST,
  inferSchemaDraft,
  isCreateTaskResult,
  isHandshakeRequired,
  isSupportedProtocolVersion,
  META_SUBSCRIPTION_ID,
  METHOD_NOT_FOUND,
  MOKEI_VERSION,
  OAUTH_CLIENT_CREDENTIALS,
  PROTOCOL_VERSIONS,
  PROTOCOLS,
  readExtension,
  serverMessage,
  TASKS,
  UNSUPPORTED_PROTOCOL_VERSION,
} from '@mokei/context-protocol'
import {
  ContextRPC,
  type RequestOptions,
  RequestTimeoutError,
  RPCError,
  splitRequestOptions,
  TransportClosedError,
  type WithRequestOptions,
} from '@mokei/context-rpc'
import { getMokeiLogger } from '@mokei/logger'
import type { SpanContext } from '@opentelemetry/api'
import { ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { lazy, raceSignal } from '@sozai/async'
import { EventEmitter } from '@sozai/event'
import { withActiveContext } from '@sozai/otel'
import { createValidator, type Schema, type StandardSchemaV1, type Validator } from '@sozai/schema'

import {
  type ClientTracing,
  createExchangeTracer,
  type TerminationReason,
} from './client-tracing.js'
import {
  CapabilityNotDeclaredError,
  ExtensionNotDeclaredError,
  InputRequiredNotSupportedError,
  ListMaxPagesError,
  MethodNotInRevisionError,
  MRTRNotSupportedError,
  StructuredContentValidationError,
  TaskInterruptedError,
  UnsupportedProtocolVersionError,
} from './errors.js'
import {
  DEFAULT_MAX_ROUNDS,
  isInputRequiredResult,
  linkedAbort,
  MRTR_METHODS,
  runInputRequiredFlow,
} from './mrtr.js'
import { capturePayload, type MessageDirection } from './observation.js'
import { SetupReader } from './setup-reader.js'
import {
  ACKNOWLEDGED_METHOD,
  type ListenHandle,
  type ListenHandlers,
  type ListenSettle,
  listenerErrors,
  SubscriptionDriver,
  type SubscriptionNotification,
  SubscriptionProtocolError,
  type SubscriptionRetry,
} from './subscriptions.js'
import { type FulfilInputRequestParams, TaskWaiter, type WaitForTaskParams } from './task-waiter.js'
import { currentTraceMeta } from './trace.js'
import { transportFailureOf } from './transport-failure.js'
import {
  type ClientParams,
  type ContextTypes,
  type CreateMessageHandler,
  type ElicitHandler,
  type ListParams,
  type ListRootsHandler,
  type PerRequestElicit,
  type PromptParams,
  type ResourceSubscriptionParams,
  splitListOptions,
  type ToolParams,
  type UnknownContextTypes,
} from './types.js'

const SERVER_MESSAGE_VALIDATORS: Record<ProtocolVersion, Validator<ServerMessage>> = {
  '2025-11-25': createValidator<Schema, ServerMessage>(PROTOCOLS['2025-11-25'].serverMessage),
  '2026-07-28': createValidator<Schema, ServerMessage>(PROTOCOLS['2026-07-28'].serverMessage),
}

const validateAnyServerMessage = createValidator<Schema, ServerMessage>(serverMessage)

const ANY_SERVER_METHODS: ReadonlySet<string> = new Set(
  PROTOCOL_VERSIONS.flatMap((version) => Array.from(PROTOCOLS[version].serverMethods)),
)

export const DEFAULT_CLIENT_INFO: Implementation = {
  name: 'Mokei',
  version: MOKEI_VERSION,
}

export const DEFAULT_INITIALIZE_PARAMS: InitializeRequest['params'] = {
  capabilities: {},
  clientInfo: DEFAULT_CLIENT_INFO,
  protocolVersion: '2025-11-25',
}

export const DEFAULT_SETUP_TIMEOUT = 30_000

export const DEFAULT_LIST_MAX_PAGES = 100

const NOTIFICATION_BUFFER_CAP = 256

const PROBE_PROTOCOL: ProtocolDefinition | null = (() => {
  const version = PROTOCOL_VERSIONS.find((candidate) => {
    const protocol = PROTOCOLS[candidate]
    return !isHandshakeRequired(protocol) && protocol.clientMethods.has('server/discover')
  })
  return version == null ? null : PROTOCOLS[version]
})()

const LIST_CHANGED_NOTIFICATIONS: ReadonlySet<string> = new Set([
  'notifications/prompts/list_changed',
  'notifications/resources/list_changed',
  'notifications/tools/list_changed',
])

const LIST_CHANGED_EVENTS: Record<
  string,
  'toolsListChanged' | 'promptsListChanged' | 'resourcesListChanged'
> = {
  'notifications/tools/list_changed': 'toolsListChanged',
  'notifications/prompts/list_changed': 'promptsListChanged',
  'notifications/resources/list_changed': 'resourcesListChanged',
}

const SUBSCRIPTION_ACK_TIMEOUT_MS = 30_000

function routeSubscriptionNotification(
  notification: ServerNotification,
): { id: RequestID; frame: { type: 'progress'; value: ServerNotification } } | null {
  const meta = (notification as { params?: { _meta?: Record<string, unknown> } }).params?._meta
  if (meta == null || !Object.hasOwn(meta, META_SUBSCRIPTION_ID)) {
    return null
  }
  const value = (meta as Record<string, unknown>)[META_SUBSCRIPTION_ID]
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isInteger(value))) {
    throw new RPCError({ code: INVALID_REQUEST, message: 'Invalid subscriptionId metadata' })
  }
  return { id: value as RequestID, frame: { type: 'progress', value: notification } }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

export type ClientEvents = {
  closed: { error?: Error }
  elicitationComplete: { elicitationId: string }
  initialized: InitializeResult
  log: Log
  promptsListChanged: undefined
  resourceUpdated: { uri: string }
  resourcesListChanged: undefined
  subscriptionRetry: SubscriptionRetry
  toolsListChanged: undefined
}

export type ClientTasks = {
  get(taskID: string): Promise<TasksGetResult>
  update(
    taskID: string,
    inputResponses: Record<string, InputResponse>,
  ): Promise<TasksAcknowledgement>
  cancel(taskID: string): Promise<TasksAcknowledgement>
  wait(
    taskID: string,
    options?: {
      signal?: AbortSignal
      onStatus?: (status: DetailedTask) => void
      toolName?: string
    },
  ): Promise<CallToolResult>
}

type HandleNotification = ProgressNotification | ServerNotification

type ClientTypes = {
  Events: ClientEvents
  MessageIn: ServerMessage
  MessageOut: ClientMessage
  HandleNotification: HandleNotification
  HandleRequest: ServerRequest
  SendNotifications: ClientNotifications
  SendRequests: ClientRequests
  SendResult: ClientResult
}

/** @internal */
export type PagedResult = { nextCursor?: string } & Record<string, unknown>

export type RequireClientExtensionParams<T extends ContextTypes = UnknownContextTypes> = {
  client: ContextClient<T>
  definition: ExtensionDefinition
  method: string
} & RequestOptions

type RequireExtensionAccess = <T extends ContextTypes>(
  params: RequireClientExtensionParams<T>,
) => Promise<Record<string, unknown>>

type ListPagesParams = {
  method: string
  key: string
  send: (params: Record<string, unknown>, options: RequestOptions) => Promise<PagedResult>
  listParams: ListParams<Record<string, unknown>>
}

export type ListPagedParams<T extends ContextTypes = UnknownContextTypes> = {
  client: ContextClient<T>
} & ListPagesParams

type ListPagedAccess = <T extends ContextTypes>(params: ListPagedParams<T>) => Promise<PagedResult>

/** @internal */
export type StreamExchangeHandlers = {
  onNotification: (notification: ServerNotification) => void
  onSettle: (reason: 'result' | 'error' | 'cancel' | 'closed', error?: Error) => void
}

type OpenStreamExchangeParams = {
  method: string
  params: Record<string, unknown>
  handlers: StreamExchangeHandlers
  signal: AbortSignal
}

type StreamExchangeAccessParams<T extends ContextTypes> = {
  client: ContextClient<T>
} & OpenStreamExchangeParams

type StreamExchangeAccess = <T extends ContextTypes>(
  params: StreamExchangeAccessParams<T>,
) => Promise<unknown>

/** @internal */
export type ListenContribution = {
  filterKey: string
  method: string
  enabled: () => boolean
  listener: (notification: ServerNotification) => void
}

type ListenContributionAccess = <T extends ContextTypes>(
  client: ContextClient<T>,
  contribution: ListenContribution,
) => () => void

/** @internal */
export let requireExtensionAccess: RequireExtensionAccess
/** @internal */
export let listPagedAccess: ListPagedAccess
/** @internal */
export let streamExchangeAccess: StreamExchangeAccess
/** @internal */
export let listenContributionAccess: ListenContributionAccess

const FIRST_EXCHANGE = Symbol('firstExchange')
const ROUND = Symbol('round')
type TracedRequestOptions = RequestOptions & { [FIRST_EXCHANGE]?: SpanContext; [ROUND]?: number }

export class ContextClient<
  T extends ContextTypes = UnknownContextTypes,
> extends ContextRPC<ClientTypes> {
  #tracing?: ClientTracing
  #exchangeTracer = createExchangeTracer(() => this.#tracing)
  #capabilities: ClientCapabilities
  #extensions = new Map<
    string,
    { definition: ExtensionDefinition; settings: Record<string, unknown> }
  >()
  #registry: ReadonlyArray<ExtensionDefinition>
  #closed = new AbortController()
  #clientInfo: Implementation
  #createMessage?: CreateMessageHandler
  #discovered: { result: DiscoverResult; expiresAt: number } | null = null
  #discovering: Promise<DiscoverResult> | null = null
  #elicit?: ElicitHandler
  #initialized: PromiseLike<InitializeResult>
  #initializationResult: InitializeResult | undefined
  #inputRequired: { autoFulfill: boolean; maxRounds: number }
  #listMaxPages: number
  #listRoots?: Array<Root> | ListRootsHandler
  #logLevel?: LoggingLevel
  #onError?: (error: Error) => void
  #subscriptionDriver: SubscriptionDriver | null = null
  #listenContributions: Set<ListenContribution> = new Set()
  #resourceListeners = new EventEmitter<Record<string, SubscriptionNotification>>()
  #honoredFilter: SubscriptionFilter | null = null
  #notificationBuffer: Array<HandleNotification> = []
  #notificationPull: (() => void) | null = null
  #hasNotificationReader = false
  #notifications: ReadableStream<HandleNotification>
  #pendingSetupRead: Promise<ReadableStreamReadResult<ServerMessage>> | null = null
  #protocol: ProtocolDefinition | null
  #reading = false
  #ready: PromiseLike<void>
  #serverCapabilities: InitializeResult['capabilities'] = {}
  #serverCapabilitySnapshot: ServerCapabilities | null = null
  #setupReader: SetupReader
  #setupTimeout: number
  #setupBuffer: Array<ServerMessage> = []
  #toolOutputSchemas = new Map<string, Validator<unknown>>()
  #taskWaiter: TaskWaiter | null = null
  #tasks: ClientTasks = {
    get: (taskID) => this.request('tasks/get', { taskId: taskID }),
    update: (taskID, inputResponses) =>
      this.request('tasks/update', { taskId: taskID, inputResponses }),
    cancel: (taskID) => this.request('tasks/cancel', { taskId: taskID }),
    wait: (taskID, options) => this.waitForTask({ taskID, ...options }),
  }

  static {
    requireExtensionAccess = ({ client, definition, method, ...options }) =>
      client.#requireExtension(definition, method, options)
    listPagedAccess = ({ client, method, key, send, listParams }) =>
      client.#listPaged({ method, key, send, listParams })
    streamExchangeAccess = ({ client, method, params, handlers, signal }) =>
      client.#openStreamExchange({ method, params, handlers, signal })
    listenContributionAccess = (client, contribution) => client.#addListenContribution(contribution)
  }

  get tasks(): ClientTasks {
    return this.#tasks
  }

  setTracing(binding: ClientTracing): void {
    this.#tracing = binding
    if (this.#discovered != null) this.#traceServerInfo(this.#discovered.result)
  }

  endTracing(reason: TerminationReason): void {
    this.#exchangeTracer.settleAll(reason)
  }

  constructor(params: ClientParams) {
    super({
      defaultRequestTimeout: params.requestTimeout,
      validateMessageIn: (message) => this.#validateServerMessage(message),
      assertMethodServed: (request) => {
        const served = this.#protocol?.serverMethods ?? ANY_SERVER_METHODS
        if (!served.has(request.method)) {
          throw new RPCError({
            code: METHOD_NOT_FOUND,
            message: `Unsupported method: ${request.method}`,
          })
        }
      },
      transport: params.transport,
      maxConcurrentRequests: params.maxConcurrentRequests,
      maxQueuedRequests: params.maxQueuedRequests,
      onError: params.onError,
      routeStreamNotification: (notification) => {
        const routed = routeSubscriptionNotification(notification as ServerNotification)
        if (routed !== null) {
          this.#traceNotification(notification.method, 'server', notification.params)
        }
        return routed
      },
    })

    this.#onError = params.onError
    this.#createMessage = params.createMessage
    this.#elicit = params.elicit
    this.#listRoots = params.listRoots

    if (params.protocolVersion !== 'auto' && !isSupportedProtocolVersion(params.protocolVersion)) {
      throw new UnsupportedProtocolVersionError({ received: params.protocolVersion })
    }

    const protocol = params.protocolVersion === 'auto' ? null : PROTOCOLS[params.protocolVersion]
    if (protocol != null) {
      this.#refuseUnsupportedHandlers(protocol)
    }

    const capabilities: ClientCapabilities = {}
    if (params.elicit != null) {
      capabilities.elicitation = {}
    }
    if (params.createMessage != null) {
      capabilities.sampling = {}
    }
    if (params.listRoots != null) {
      capabilities.roots = {}
    }

    this.#capabilities = capabilities
    this.#registry = params._registry ?? EXTENSIONS
    if (params.tasks === true) {
      this.#enableExtension(TASKS)
    }
    if (params.oauthClientCredentials === true) {
      this.#enableExtension(OAUTH_CLIENT_CREDENTIALS)
    }
    for (const { definition, settings } of params._extensions ?? []) {
      this.#enableExtension(definition, settings)
    }
    for (const extension of params.extensions ?? []) {
      if ('definition' in extension) {
        this.#enableExtension(extension.definition, extension.settings)
      } else {
        this.#enableExtension(extension)
      }
    }
    this.#tracing = params.tracing
    this.#clientInfo = params.clientInfo ?? DEFAULT_CLIENT_INFO
    this.#initialized = lazy(() => this.#initialize())
    this.#listMaxPages = params.listMaxPages ?? DEFAULT_LIST_MAX_PAGES
    this.#inputRequired = {
      autoFulfill: params.inputRequired?.autoFulfill ?? true,
      maxRounds: params.inputRequired?.maxRounds ?? DEFAULT_MAX_ROUNDS,
    }
    this.#logLevel = params.logLevel
    this.#protocol = protocol
    this.#ready = lazy(() => this.#setup())
    this.#setupTimeout = params.setupTimeout ?? DEFAULT_SETUP_TIMEOUT
    this.#setupReader = new SetupReader({
      io: {
        trace: (method, id, params) => {
          const exchange = this.#exchangeTracer.startOutgoing(method, params)
          exchange.setID(id)
          return exchange
        },
        allocateID: () => this._getNextRequestID(),
        write: (message) => super._write(message),
        takeBuffered: (matches) => {
          const index = this.#setupBuffer.findIndex(matches)
          if (index === -1) {
            return undefined
          }
          const [message] = this.#setupBuffer.splice(index, 1)
          return message
        },
        readNextFrame: () => {
          this.#pendingSetupRead ??= super._read().finally(() => {
            this.#pendingSetupRead = null
          })
          return this.#pendingSetupRead
        },
        handBackFrame: (message) => {
          this.#setupBuffer.push(message)
        },
      },
      setupTimeout: this.#setupTimeout,
    })
    this.#notifications = new ReadableStream<HandleNotification>(
      {
        pull: (controller) => {
          const next = this.#notificationBuffer.shift()
          if (next != null) {
            controller.enqueue(next)
            return
          }
          return new Promise<void>((resolve) => {
            this.#notificationPull = () => {
              this.#notificationPull = null
              const queued = this.#notificationBuffer.shift()
              if (queued != null) {
                controller.enqueue(queued)
              }
              resolve()
            }
          })
        },
        cancel: () => {
          this.#hasNotificationReader = false
          this.#notificationBuffer = []
          this.#notificationPull = null
        },
      },
      new CountQueuingStrategy({ highWaterMark: 0 }),
    )
  }

  #validateServerMessage(message: unknown): StandardSchemaV1.Result<ServerMessage> {
    const protocol = this.#protocol
    return protocol == null
      ? validateAnyServerMessage(message)
      : SERVER_MESSAGE_VALIDATORS[protocol.version](message)
  }

  #refuseUnsupportedHandlers(protocol: ProtocolDefinition): void {
    const reachable = (method: string): boolean => {
      return protocol.serverMethods.has(method) || protocol.inputRequestMethods.has(method)
    }
    if (this.#createMessage != null && !reachable('sampling/createMessage')) {
      throw new MRTRNotSupportedError({ handler: 'createMessage', version: protocol.version })
    }
    if (this.#elicit != null && !reachable('elicitation/create')) {
      throw new MRTRNotSupportedError({ handler: 'elicit', version: protocol.version })
    }
    if (this.#listRoots != null && !reachable('roots/list')) {
      throw new MRTRNotSupportedError({ handler: 'listRoots', version: protocol.version })
    }
  }

  async request<Method extends keyof ClientTypes['SendRequests']>(
    method: Method,
    params: ClientTypes['SendRequests'][Method]['Params'],
    options?: RequestOptions & PerRequestElicit,
  ): Promise<ClientTypes['SendRequests'][Method]['Result']> {
    await this.#ready
    const protocol = this.#requireProtocol()
    if (!protocol.clientMethods.has(method as string)) {
      throw new MethodNotInRevisionError({ method: method as string, version: protocol.version })
    }
    this.#refuseUndeclaredExtension(method as string, params, protocol)
    const traced = options as TracedRequestOptions | undefined
    const firstContext = traced?.[FIRST_EXCHANGE]
    const exchange = this.#exchangeTracer.startOutgoing(method as string, params, {
      links: firstContext === undefined ? [] : [{ context: firstContext }],
      traceAttributes: options?.traceAttributes,
      round: traced?.[ROUND],
    })
    const first = firstContext ?? exchange.span.spanContext()
    return withActiveContext(exchange.context, async () => {
      const decorated = this.#decorateParams(
        protocol,
        params != null && typeof params === 'object' ? (params as Record<string, unknown>) : {},
      )
      const startedAt = Date.now()
      let result: ClientTypes['SendRequests'][Method]['Result']
      try {
        result = await super.request(method, decorated as typeof params, {
          ...options,
          onRequestID: (id) => {
            exchange.setID(id)
            options?.onRequestID?.(id)
          },
        })
        exchange.succeed(result)
      } catch (cause) {
        const error = toError(cause)
        if (
          cause instanceof RequestTimeoutError ||
          options?.signal?.aborted ||
          error.name === 'AbortError'
        ) {
          exchange.fail('cancelled', error.message)
        } else if (cause instanceof RPCError) {
          exchange.failRPC(cause)
        } else {
          exchange.fail(
            cause instanceof TransportClosedError ? 'context.lost' : '_OTHER',
            error.message,
          )
        }
        throw cause
      }
      if (!isInputRequiredResult(result)) {
        return result
      }
      const refuse = (error: InputRequiredNotSupportedError): InputRequiredNotSupportedError => {
        if (method === 'tools/call') {
          this.#exchangeTracer.recordLocalFailure({
            method,
            params,
            links: [{ context: first }],
            traceAttributes: options?.traceAttributes,
            round: 0,
            error,
          })
        }
        return error
      }
      if (protocol.inputRequestMethods.size === 0 || !MRTR_METHODS.has(method as string)) {
        throw refuse(
          new InputRequiredNotSupportedError({
            reason:
              protocol.inputRequestMethods.size === 0
                ? `protocol version ${protocol.version} has no multi round-trip requests`
                : `${method as string} cannot suspend on input`,
          }),
        )
      }
      if (options?.allowInputRequired) {
        return result as ClientTypes['SendRequests'][Method]['Result']
      }
      if (!this.#inputRequired.autoFulfill) {
        throw refuse(
          new InputRequiredNotSupportedError({
            reason:
              'auto-fulfilment is disabled (pass `allowInputRequired` to receive it, or enable `inputRequired.autoFulfill`)',
          }),
        )
      }
      let legs = 1
      let suspended = true
      const flowAbort = linkedAbort([options?.signal, this.#closed.signal])
      try {
        return (await runInputRequiredFlow({
          method: method as string,
          first: result,
          maxRounds: this.#inputRequired.maxRounds,
          timeout: options?.timeout,
          maxTotalTimeout: options?.maxTotalTimeout,
          startedAt,
          signal: flowAbort.signal,
          dispatch: (key, inputRequest, signal) =>
            this.#fulfilInputRequest({
              key,
              request: inputRequest,
              signal,
              elicit: options?.elicit,
            }),
          retry: async (retryParams, timeout) => {
            const round = legs++
            suspended = false
            const retried = await this.request(
              method,
              { ...(params as object), ...retryParams } as typeof params,
              {
                ...options,
                allowInputRequired: true,
                timeout,
                [FIRST_EXCHANGE]: first,
                [ROUND]: round,
              } as TracedRequestOptions,
            )
            suspended = isInputRequiredResult(retried)
            return retried
          },
        })) as ClientTypes['SendRequests'][Method]['Result']
      } catch (cause) {
        if (suspended && method === 'tools/call') {
          this.#exchangeTracer.recordLocalFailure({
            method,
            params,
            links: [{ context: first }],
            traceAttributes: options?.traceAttributes,
            round: legs - 1,
            error: cause,
            ...(options?.signal?.aborted && cause === options.signal.reason
              ? { errorType: 'cancelled' }
              : {}),
          })
        }
        throw cause
      } finally {
        flowAbort.dispose()
      }
    })
  }

  async notify<Event extends keyof ClientTypes['SendNotifications'] & string>(
    event: Event,
    params: ClientTypes['SendNotifications'][Event]['params'],
  ): Promise<void> {
    await this.#ready
    const protocol = this.#requireProtocol()
    const method = `notifications/${event}`
    if (!protocol.clientNotifications.has(method)) {
      throw new MethodNotInRevisionError({ method: method, version: protocol.version })
    }
    const decorated = protocol.decorateNotification(params)
    this.#traceNotification(method, 'client', decorated)
    await super.notify(event, decorated as typeof params)
  }

  async #initialize(): Promise<InitializeResult> {
    const protocol = this.#requireProtocol()
    const { result, negotiatedRevision } = await this.#setupReader.driveInitialize({
      protocolVersion: protocol.version,
      clientInfo: this.#clientInfo,
      capabilities: this.#capabilitiesFor(protocol),
    })
    if (negotiatedRevision !== protocol.version) {
      await this.dispose()
      throw new UnsupportedProtocolVersionError({
        received: negotiatedRevision,
        expected: protocol.version,
      })
    }
    this.#serverCapabilities = result.capabilities
    this.#startReadLoop()
    this.#traceNotification('notifications/initialized', 'client', undefined)
    await super._write({ jsonrpc: '2.0', method: 'notifications/initialized' })
    this.#initializationResult = result
    this.events.fire('initialized', result)
    return result
  }

  async #setup(): Promise<void> {
    try {
      const probed = this.#protocol == null
      const protocol = this.#protocol ?? (await this.#probe())
      this.#protocol = protocol
      this.#refuseUnsupportedHandlers(protocol)
      if (isHandshakeRequired(protocol)) {
        await this.#initialized
        return
      }
      if (!probed) {
        await this.#setupDiscover()
      }
      this.#startReadLoop()
      this.#maybeAutoOpenSubscriptions()
    } catch (cause) {
      await this.dispose()
      throw cause
    }
  }

  #maybeAutoOpenSubscriptions(): void {
    const protocol = this.#protocol
    if (protocol == null || !protocol.clientMethods.has('subscriptions/listen')) {
      return
    }
    if (
      this.#serverCapabilitySnapshot?.resources?.subscribe !== true &&
      !this.#hasEnabledListenContribution()
    ) {
      return
    }
    this.#ensureSubscriptionDriver()
      .open()
      .catch(() => {})
  }

  async #setupDiscover(): Promise<void> {
    let result: DiscoverResult
    try {
      result = await this.#sendDiscover(this.#requireProtocol())
    } catch (cause) {
      if (cause instanceof RPCError) {
        return
      }
      throw cause
    }
    this.#seedDiscovery(result)
  }

  #seedDiscovery(result: DiscoverResult): void {
    const ttlMs = typeof result.ttlMs === 'number' && result.ttlMs > 0 ? result.ttlMs : 0
    this.#discovered = { result, expiresAt: Date.now() + ttlMs }
    this.#serverCapabilitySnapshot = result.capabilities ?? {}
    this.#traceServerInfo(result)
  }

  #traceServerInfo(result: DiscoverResult): void {
    const serverInfo = result._meta?.['io.modelcontextprotocol/serverInfo']
    if (
      serverInfo != null &&
      typeof serverInfo === 'object' &&
      'name' in serverInfo &&
      typeof serverInfo.name === 'string'
    ) {
      this.#tracing?.contextSpan?.setAttribute('mokei.server.name', serverInfo.name)
    }
  }

  #enableExtension(definition: ExtensionDefinition, settings?: Record<string, unknown>): void {
    this.#extensions.set(definition.id, {
      definition,
      settings: declareExtension(definition, settings),
    })
  }

  #capabilitiesFor(protocol: ProtocolDefinition): ClientCapabilities {
    const enabled = new Map(
      Array.from(this.#extensions.values(), ({ definition, settings }) => [definition, settings]),
    )
    const extensions = extensionsFor(enabled, protocol.version)
    return extensions == null ? this.#capabilities : { ...this.#capabilities, extensions }
  }

  #refuseUndeclaredExtension(method: string, params: unknown, protocol: ProtocolDefinition): void {
    const definition = extensionForClientMethod(method, this.#registry)
    if (definition != null) {
      this.#refuseUndeclaredDefinition(definition, method, protocol)
    }
    if (method === 'subscriptions/listen') {
      const filter = (params as { notifications?: SubscriptionFilter } | undefined)?.notifications
      this.#refuseUndeclaredTaskFilter(filter, protocol)
    }
  }

  #refuseUndeclaredDefinition(
    definition: ExtensionDefinition,
    method: string,
    protocol: ProtocolDefinition,
  ): void {
    if (
      !this.#extensions.has(definition.id) ||
      !definition.protocolVersions.has(protocol.version)
    ) {
      throw new MethodNotInRevisionError({
        method,
        version: protocol.version,
        hint: `the ${definition.id} extension is not enabled`,
      })
    }
  }

  #refuseUndeclaredTaskFilter(
    filter: SubscriptionFilter | undefined,
    protocol: ProtocolDefinition,
  ): void {
    if (filter?.taskIds != null && !this.#extensions.has(TASKS.id)) {
      throw new MethodNotInRevisionError({
        method: 'subscriptions/listen',
        version: protocol.version,
        message: `Task filters on subscriptions/listen require the ${TASKS.id} extension; create the client with tasks: true`,
      })
    }
  }

  async #probe(): Promise<ProtocolDefinition> {
    const candidate = PROBE_PROTOCOL
    if (candidate == null) {
      return this.#fallBackFromProbe([], null)
    }
    try {
      this.#seedDiscovery(await this.#sendDiscover(candidate))
      return candidate
    } catch (cause) {
      const supported =
        cause instanceof RPCError && cause.code === UNSUPPORTED_PROTOCOL_VERSION
          ? ((cause.data as { supported?: Array<string> } | undefined)?.supported ?? [])
          : []
      return this.#fallBackFromProbe(supported, candidate.version)
    }
  }

  #fallBackFromProbe(
    supported: Array<string>,
    refused: ProtocolVersion | null,
  ): ProtocolDefinition {
    const agreed = PROTOCOL_VERSIONS.find(
      (version) => version !== refused && supported.includes(version),
    )
    this.#protocol = agreed == null ? PROTOCOLS['2025-11-25'] : PROTOCOLS[agreed]
    this.#resetDiscovery()
    return this.#protocol
  }

  async #sendDiscover(protocol: ProtocolDefinition): Promise<DiscoverResult> {
    const { result } = await this.#setupReader.driveDiscover({
      protocol,
      clientInfo: this.#clientInfo,
      capabilities: this.#capabilitiesFor(protocol),
      logLevel: this.#logLevel,
    })
    return result
  }

  #resetDiscovery(): void {
    this.#discovered = null
    this.#serverCapabilitySnapshot = null
  }

  #requireProtocol(): ProtocolDefinition {
    if (this.#protocol == null) {
      throw new Error("The 'auto' protocol version has not been resolved yet")
    }
    return this.#protocol
  }

  #startReadLoop(): void {
    if (this.#reading) {
      return
    }
    if (this.#pendingSetupRead != null) {
      throw new Error(
        '#startReadLoop() invariant violated: a setup-phase read is still outstanding',
      )
    }
    this.#reading = true
    this._handle()
  }

  async _read(): Promise<ReadableStreamReadResult<ServerMessage>> {
    if (this.#setupBuffer.length > 0) {
      const value = this.#setupBuffer.shift() as ServerMessage
      return { done: false, value }
    }
    return await super._read()
  }

  _beforeTransportClose(_reason: Error): void {
    this.#subscriptionDriver?.dispose()
  }

  _onTransportClosed(reason?: Error): void {
    this.#closed.abort(reason ?? new TransportClosedError())
    this.#exchangeTracer.settleAll('lost')
    this.#subscriptionDriver?.dispose()
    this.events.fire('closed', { error: reason })
  }

  async _write(message: ClientMessage): Promise<void> {
    await this.#ready
    await super._write(message)
  }

  #traceNotification(method: string, direction: MessageDirection, params: unknown): void {
    const binding = this.#tracing
    const span = binding?.contextSpan
    if (span === undefined) return
    withActiveContext(trace.setSpan(ROOT_CONTEXT, span), () => {
      const captured = span.isRecording() ? capturePayload(params, binding?.payloads) : undefined
      getMokeiLogger('mcp')
        .getChild('notification')
        .debug('MCP notification {method}', {
          method,
          direction,
          ...(captured === undefined ? {} : { payload: captured.payload }),
          ...(captured?.truncated ? { 'mokei.payload.truncated': true } : {}),
        })
    })
  }

  _handleMessage(message: ServerMessage): Response | null | Promise<Response | null> {
    if (
      message.id == null &&
      message.method === 'notifications/cancelled' &&
      this.#validateServerMessage(message).issues == null
    ) {
      this.#traceNotification(message.method, 'server', message.params)
    }
    return super._handleMessage(message)
  }

  _handleNotification(notification: HandleNotification): void {
    this.#traceNotification(notification.method, 'server', notification.params)
    if (notification.method === 'notifications/message') {
      this.events.fire('log', notification.params)
    }
    if (notification.method === 'notifications/elicitation/complete') {
      const { elicitationId } = notification.params
      this.events.fire('elicitationComplete', { elicitationId })
    }
    if (notification.method === 'notifications/tools/list_changed') {
      this.#toolOutputSchemas.clear()
    }
    if (LIST_CHANGED_NOTIFICATIONS.has(notification.method)) {
      this.#resetDiscovery()
    }
    this.#pushNotification(notification)
  }

  #pushNotification(notification: HandleNotification): void {
    if (!this.#hasNotificationReader) {
      return
    }
    this.#notificationBuffer.push(notification)
    if (this.#notificationBuffer.length > NOTIFICATION_BUFFER_CAP) {
      this.#notificationBuffer.shift()
    }
    this.#notificationPull?.()
  }

  async subscribeResource(params: ResourceSubscriptionParams): Promise<void> {
    await this.#ready
    const protocol = this.#requireProtocol()
    if (!protocol.clientMethods.has('subscriptions/listen')) {
      throw new MethodNotInRevisionError({
        method: 'subscriptions/listen',
        version: protocol.version,
      })
    }
    await this.#ensureSubscriptionDriver().subscribeResource(params)
  }

  async unsubscribeResource(params: ResourceSubscriptionParams): Promise<void> {
    await this.#ready
    const protocol = this.#requireProtocol()
    if (!protocol.clientMethods.has('subscriptions/listen')) {
      throw new MethodNotInRevisionError({
        method: 'subscriptions/listen',
        version: protocol.version,
      })
    }
    await this.#ensureSubscriptionDriver().unsubscribeResource(params)
  }

  onResourceUpdated(
    uri: string,
    listener: (notification: SubscriptionNotification) => void,
  ): () => void {
    return this.#resourceListeners.on(uri, listener)
  }

  get discoveredCapabilities(): ServerCapabilities | null {
    return this.#serverCapabilitySnapshot
  }

  get subscriptionFilter(): SubscriptionFilter | null {
    return this.#honoredFilter
  }

  get closedSignal(): AbortSignal {
    return this.#closed.signal
  }

  #ensureSubscriptionDriver(): SubscriptionDriver {
    let driver = this.#subscriptionDriver
    if (driver == null) {
      driver = new SubscriptionDriver({
        openListen: (filter, handlers) => this.#openResourceListen(filter, handlers),
        filter: this.#autoOpenFilter(),
        extraFilter: () => this.#contributedListenFilter(),
        onNotification: (notification) => this.#handleSubscriptionNotification(notification),
        onError: (error) => this.#reportSubscriptionError(error),
        onRetry: (retry) => {
          this.events.fire('subscriptionRetry', retry)
        },
        ackTimeoutMs: SUBSCRIPTION_ACK_TIMEOUT_MS,
      })
      this.#subscriptionDriver = driver
    }
    return driver
  }

  #autoOpenFilter(): SubscriptionFilter {
    const caps = this.#serverCapabilitySnapshot
    const filter: SubscriptionFilter = {}
    if (caps?.tools?.listChanged === true) {
      filter.toolsListChanged = true
    }
    if (caps?.prompts?.listChanged === true) {
      filter.promptsListChanged = true
    }
    if (caps?.resources?.listChanged === true) {
      filter.resourcesListChanged = true
    }
    return filter
  }

  #contributedListenFilter(): SubscriptionFilter {
    const filter: Record<string, unknown> = {}
    for (const contribution of this.#listenContributions) {
      if (contribution.enabled()) {
        filter[contribution.filterKey] = true
      }
    }
    return filter as SubscriptionFilter
  }

  #hasEnabledListenContribution(): boolean {
    for (const contribution of this.#listenContributions) {
      if (contribution.enabled()) return true
    }
    return false
  }

  #addListenContribution(contribution: ListenContribution): () => void {
    const entry = { ...contribution }
    this.#listenContributions.add(entry)
    const protocol = this.#protocol
    if (
      this.#reading &&
      !this.#closed.signal.aborted &&
      protocol?.clientMethods.has('subscriptions/listen') === true &&
      entry.enabled()
    ) {
      this.#ensureSubscriptionDriver()
        .open()
        .catch(() => {})
    }
    return () => {
      this.#listenContributions.delete(entry)
    }
  }

  async #openStreamExchange({
    method,
    params,
    handlers,
    signal,
  }: OpenStreamExchangeParams): Promise<unknown> {
    await raceSignal(this.#ready, signal)
    const protocol = this.#requireProtocol()
    const definition = extensionForClientMethod(method, this.#registry)
    if (definition == null || !protocol.clientMethods.has(method)) {
      throw new MethodNotInRevisionError({ method, version: protocol.version })
    }
    await this.#requireExtension(definition, method, { signal })
    signal.throwIfAborted()
    const traced = this.#exchangeTracer.startOutgoing(method, params)
    return withActiveContext(traced.context, () => {
      const exchange = this._registerStreamExchange({
        method,
        params: this.#decorateParams(protocol, params),
        handlers: {
          onProgress: (value) => handlers.onNotification(value as ServerNotification),
          onSettle: (settle) => {
            if (settle.reason === 'error' && settle.error instanceof RPCError) {
              traced.failRPC(settle.error)
            } else if (settle.reason !== 'result') {
              traced.fail(
                settle.reason === 'cancel'
                  ? 'cancelled'
                  : settle.reason === 'closed'
                    ? 'context.lost'
                    : '_OTHER',
                settle.error?.message,
              )
            }
            handlers.onSettle(settle.reason, settle.error)
          },
        },
        signal,
        onRequestID: (id) => traced.setID(id),
      })
      exchange.then(
        (value) => traced.succeed(value),
        () => {},
      )
      return exchange
    })
  }

  #decorateParams(
    protocol: ProtocolDefinition,
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const trace = currentTraceMeta()
    const base = { ...params }
    if (trace.traceparent != null) {
      base._meta = { ...(base._meta as Record<string, unknown> | undefined), ...trace }
    }
    return protocol.decorateRequest(base, {
      capabilities: this.#capabilitiesFor(protocol),
      clientInfo: this.#clientInfo,
      logLevel: this.#logLevel,
    }) as Record<string, unknown>
  }

  #openResourceListen(filter: SubscriptionFilter, handlers: ListenHandlers): ListenHandle {
    return this.#openListen(filter, {
      ...handlers,
      onNotification: (notification) => {
        if ((notification as { method?: unknown }).method === ACKNOWLEDGED_METHOD) {
          const honored = (notification as { params?: { notifications?: SubscriptionFilter } })
            .params?.notifications
          if (honored != null) this.#honoredFilter = honored
        }
        handlers.onNotification(notification)
      },
    })
  }

  #openListen(filter: SubscriptionFilter, handlers: ListenHandlers): ListenHandle {
    this.#refuseUndeclaredTaskFilter(filter, this.#requireProtocol())
    const traced = this.#exchangeTracer.startOutgoing('subscriptions/listen', {
      notifications: filter,
    })
    return withActiveContext(traced.context, () => {
      const params = this.#decorateParams(this.#requireProtocol(), { notifications: filter })

      const controller = new AbortController()
      let subscriptionId: RequestID | undefined
      const exchange = this._registerStreamExchange({
        method: 'subscriptions/listen',
        params,
        handlers: {
          onProgress: (value) => {
            const notification = value as SubscriptionNotification
            if ((notification as { method?: unknown }).method === ACKNOWLEDGED_METHOD) {
              const meta = (notification as { params?: { _meta?: Record<string, unknown> } }).params
                ?._meta
              const id = meta?.[META_SUBSCRIPTION_ID]
              if (typeof id === 'string' || typeof id === 'number') {
                subscriptionId = id
              }
            }
            handlers.onNotification(notification)
          },
          onSettle: (settle) => {
            if (settle.reason === 'result') {
              exchange.then(
                (value) => {
                  const verified = this.#verifyTerminal(value, subscriptionId)
                  if (verified.reason === 'result') traced.succeed(value)
                  else traced.fail('_OTHER', verified.error?.message)
                  handlers.onSettle(verified)
                },
                () => {},
              )
            } else {
              if (settle.reason === 'error' && settle.error instanceof RPCError) {
                traced.failRPC(settle.error)
              } else {
                traced.fail(
                  settle.reason === 'cancel'
                    ? 'cancelled'
                    : settle.reason === 'closed'
                      ? 'context.lost'
                      : '_OTHER',
                  settle.error?.message,
                )
              }
              handlers.onSettle(settle)
            }
          },
        },
        signal: controller.signal,
        onRequestID: (id) => traced.setID(id),
      })
      exchange.catch(() => {})
      return {
        exchange,
        abort: (reason?: Error) => controller.abort(reason),
      }
    })
  }

  #verifyTerminal(value: unknown, subscriptionId: RequestID | undefined): ListenSettle {
    const meta = (value as { _meta?: Record<string, unknown> } | null | undefined)?._meta
    const id = meta?.[META_SUBSCRIPTION_ID]
    if (subscriptionId != null && id !== subscriptionId) {
      const error = new SubscriptionProtocolError({
        message: `Terminal subscriptions/listen result subscriptionId (${String(id)}) does not match the listen request id (${String(subscriptionId)})`,
      })
      this.#reportSubscriptionError(error)
      return { reason: 'error', error }
    }
    return { reason: 'result' }
  }

  #handleSubscriptionNotification(notification: SubscriptionNotification): void {
    const method = (notification as { method?: string }).method
    if (method === 'notifications/tools/list_changed') {
      this.#toolOutputSchemas.clear()
    }
    if (method != null && LIST_CHANGED_NOTIFICATIONS.has(method)) {
      this.#resetDiscovery()
      const listChangedEvent = LIST_CHANGED_EVENTS[method]
      if (listChangedEvent != null) {
        this.events.fire(listChangedEvent)
      }
    }
    if (method === 'notifications/resources/updated') {
      const uri = (notification as { params?: { uri?: string } }).params?.uri
      if (uri != null) {
        void this.#resourceListeners.emit(uri, notification).catch((error) => {
          for (const listenerError of listenerErrors(error))
            this.#reportSubscriptionError(listenerError)
        })
        this.events.fire('resourceUpdated', { uri })
      }
    }
    for (const contribution of this.#listenContributions) {
      if (contribution.method === method) {
        try {
          void Promise.resolve(contribution.listener(notification)).catch((error: unknown) => {
            this.#reportSubscriptionError(toError(error))
          })
        } catch (error) {
          this.#reportSubscriptionError(toError(error))
        }
      }
    }
    this.#pushNotification(notification)
  }

  #reportSubscriptionError(error: Error): void {
    try {
      void Promise.resolve(this.#onError?.(error)).catch(() => {})
    } catch {}
  }

  async #fulfilInputRequest({
    key,
    request,
    signal,
    elicit,
  }: FulfilInputRequestParams): Promise<InputResponse> {
    switch (request.method) {
      case 'sampling/createMessage':
        if (this.#createMessage != null) {
          return await this.#createMessage({ params: request.params, signal })
        }
        break
      case 'elicitation/create':
        if (this.#elicit != null) {
          return await (elicit ?? this.#elicit)({ params: request.params, signal })
        }
        break
      case 'roots/list':
        if (this.#listRoots != null) {
          const roots = Array.isArray(this.#listRoots)
            ? this.#listRoots
            : await this.#listRoots({ signal })
          return { roots }
        }
        break
    }
    throw new InputRequiredNotSupportedError({
      reason: `no handler is configured for the "${request.method}" input request "${key}" (declare the "${INPUT_REQUEST_CAPABILITIES[request.method]}" capability by passing its handler to the client)`,
    })
  }

  async _handleRequest(request: ServerRequest, signal: AbortSignal): Promise<ClientResult> {
    const exchange = this.#exchangeTracer.startIncoming({
      method: request.method,
      params: request.params,
      id: request.id,
      meta: request.params?._meta,
    })
    const abort = () => queueMicrotask(() => exchange.fail('cancelled'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    return withActiveContext(exchange.context, async () => {
      try {
        const result = await this.#dispatchRequest(request, signal)
        exchange.succeed(result)
        return result
      } catch (cause) {
        if (!signal.aborted && cause instanceof RPCError) exchange.failRPC(cause)
        else {
          exchange.fail(
            signal.aborted
              ? 'cancelled'
              : cause instanceof TransportClosedError
                ? 'context.lost'
                : '_OTHER',
            cause instanceof Error ? cause.message : String(cause),
          )
        }
        throw cause
      } finally {
        signal.removeEventListener('abort', abort)
      }
    })
  }

  async #dispatchRequest(request: ServerRequest, signal: AbortSignal): Promise<ClientResult> {
    switch (request.method) {
      case 'ping':
        if (this.#requireProtocol().serverMethods.has('ping')) {
          return {}
        }
        break
      case 'elicitation/create': {
        if (this.#elicit != null) {
          return await this.#elicit({ params: request.params, signal })
        }
        break
      }
      case 'roots/list': {
        if (this.#listRoots == null) {
          throw new RPCError({ code: METHOD_NOT_FOUND, message: 'roots capability not supported' })
        }
        const roots = Array.isArray(this.#listRoots)
          ? this.#listRoots
          : await this.#listRoots({ signal })
        return { roots }
      }
      case 'sampling/createMessage':
        if (this.#createMessage != null) {
          return await this.#createMessage({ params: request.params, signal })
        }
        break
      default:
        break
    }
    throw new RPCError({ code: METHOD_NOT_FOUND, message: 'Method not implemented' })
  }

  #requireServerCapability(capability: 'logging'): void {
    if (this.#serverCapabilities[capability] == null) {
      throw new CapabilityNotDeclaredError({ capability: capability })
    }
  }

  async #requireServerCapabilityAsync(
    capability: 'tools' | 'completions',
    options?: RequestOptions,
  ): Promise<void> {
    const capabilities = await this.#serverCapabilitiesAsync(options)
    if (capabilities[capability] == null) {
      throw new CapabilityNotDeclaredError({ capability: capability })
    }
  }

  async #serverCapabilitiesAsync(options?: RequestOptions): Promise<ServerCapabilities> {
    const protocol = this.#requireProtocol()
    if (isHandshakeRequired(protocol)) {
      return this.#serverCapabilities
    }
    if (this.#serverCapabilitySnapshot == null) {
      const result = await this.discover(options)
      this.#serverCapabilitySnapshot = result.capabilities
    }
    return this.#serverCapabilitySnapshot
  }

  async getServerExtension(
    definition: ExtensionDefinition,
    options?: RequestOptions,
  ): Promise<Record<string, unknown> | null> {
    await this.#ready
    return readExtension(await this.#serverCapabilitiesAsync(options), definition)
  }

  async #requireExtension(
    definition: ExtensionDefinition,
    method: string,
    options?: RequestOptions,
  ): Promise<Record<string, unknown>> {
    await this.#ready
    this.#refuseUndeclaredDefinition(definition, method, this.#requireProtocol())
    return await this.#requireServerExtensionAsync(definition, options)
  }

  async #requireServerExtensionAsync(
    definition: ExtensionDefinition,
    options?: RequestOptions,
  ): Promise<Record<string, unknown>> {
    const settings = await this.getServerExtension(definition, options)
    if (settings == null) {
      throw new ExtensionNotDeclaredError({ extension: definition.id })
    }
    return settings
  }

  get notifications(): ReadableStream<ServerNotification> {
    this.#hasNotificationReader = true
    return this.#notifications as ReadableStream<ServerNotification>
  }

  get protocolVersion(): ProtocolVersion {
    return this.#requireProtocol().version
  }

  async initialize(): Promise<InitializeResult> {
    await this.#ready
    const protocol = this.#requireProtocol()
    if (!isHandshakeRequired(protocol)) {
      throw new Error(
        `initialize() is not applicable to protocol version ${protocol.version}: it does not require a handshake`,
      )
    }
    return await this.#initialized
  }

  get initializationResult(): InitializeResult | undefined {
    return this.#initializationResult
  }

  async discover(options?: RequestOptions): Promise<DiscoverResult> {
    await this.#ready
    const protocol = this.#requireProtocol()
    if (isHandshakeRequired(protocol)) {
      throw new Error(
        `server/discover does not exist in protocol version ${protocol.version}; use initialize()`,
      )
    }
    if (this.#discovered != null && Date.now() < this.#discovered.expiresAt) {
      return this.#discovered.result
    }
    this.#discovering ??= this.request('server/discover', {}, options)
      .then((result) => {
        const ttlMs = typeof result.ttlMs === 'number' && result.ttlMs > 0 ? result.ttlMs : 0
        this.#discovered = { result, expiresAt: Date.now() + ttlMs }
        this.#traceServerInfo(result)
        return result
      })
      .finally(() => {
        this.#discovering = null
      })
    return await this.#discovering
  }

  async setLoggingLevel(params: WithRequestOptions<SetLevelRequest['params']>): Promise<Result> {
    await this.#ready
    const protocol = this.#requireProtocol()
    if (!protocol.clientMethods.has('logging/setLevel')) {
      throw new MethodNotInRevisionError({
        method: 'logging/setLevel',
        version: protocol.version,
        hint: 'the log level travels per request via _meta instead (see ClientParams.logLevel)',
      })
    }
    this.#requireServerCapability('logging')
    const [wireParams, options] = splitRequestOptions(params)
    return await this.request('logging/setLevel', wireParams, options)
  }

  async complete(params: WithRequestOptions<CompleteRequest['params']>): Promise<CompleteResult> {
    await this.#ready
    const [wireParams, options] = splitRequestOptions(params)
    await this.#requireServerCapabilityAsync('completions', options)
    return await this.request('completion/complete', wireParams, options)
  }

  async #listPaged({ method, key, send, listParams }: ListPagesParams): Promise<PagedResult> {
    await this.#ready

    const [params, { maxPages: maxPagesParam, ...options }] = splitListOptions(listParams)

    if (params.cursor != null) {
      return await send(params, options)
    }

    const maxPages = maxPagesParam ?? this.#listMaxPages
    const items: Array<unknown> = []
    let cursor: string | undefined
    let pages = 0

    while (true) {
      const page = await send(cursor == null ? params : { ...params, cursor }, options)
      pages += 1

      const pageItems = page[key]
      if (Array.isArray(pageItems)) {
        items.push(...pageItems)
      }

      if (page.nextCursor == null) {
        const { nextCursor: _nextCursor, ...rest } = page
        return { ...rest, [key]: items }
      }
      if (pages >= maxPages) {
        throw new ListMaxPagesError({
          method: method,
          pages: pages,
          cursor: page.nextCursor,
          results: items,
        })
      }
      cursor = page.nextCursor
    }
  }

  async listPrompts(
    params: ListParams<ListPromptsRequest['params']> = {},
  ): Promise<ListPromptsResult> {
    const result = await this.#listPaged({
      method: 'prompts/list',
      key: 'prompts',
      send: (pageParams, options) => {
        return this.request(
          'prompts/list',
          pageParams as ListPromptsRequest['params'],
          options,
        ) as Promise<PagedResult>
      },
      listParams: params,
    })
    return result as ListPromptsResult
  }

  getPrompt(
    params: WithRequestOptions<PromptParams<T>> & PerRequestElicit & { allowInputRequired?: false },
  ): Promise<GetPromptResult>
  getPrompt(
    params: WithRequestOptions<PromptParams<T>> & PerRequestElicit & { allowInputRequired: true },
  ): Promise<GetPromptResult | InputRequiredResult>
  getPrompt(
    params: WithRequestOptions<PromptParams<T>> &
      PerRequestElicit & { allowInputRequired: boolean },
  ): Promise<GetPromptResult | InputRequiredResult>
  getPrompt(
    params: WithRequestOptions<PromptParams<T>> & PerRequestElicit,
  ): Promise<GetPromptResult | InputRequiredResult> {
    const { elicit, ...requestParams } = params
    const [wireParams, options] = splitRequestOptions(requestParams)
    return this.request('prompts/get', wireParams as GetPromptRequest['params'], {
      ...options,
      elicit,
    })
  }

  async listResources(
    params: ListParams<ListResourcesRequest['params']> = {},
  ): Promise<ListResourcesResult> {
    const result = await this.#listPaged({
      method: 'resources/list',
      key: 'resources',
      send: (pageParams, options) => {
        return this.request(
          'resources/list',
          pageParams as ListResourcesRequest['params'],
          options,
        ) as Promise<PagedResult>
      },
      listParams: params,
    })
    return result as ListResourcesResult
  }

  async listResourceTemplates(
    params: ListParams<ListResourceTemplatesRequest['params']> = {},
  ): Promise<ListResourceTemplatesResult> {
    const result = await this.#listPaged({
      method: 'resources/templates/list',
      key: 'resourceTemplates',
      send: (pageParams, options) => {
        return this.request(
          'resources/templates/list',
          pageParams as ListResourceTemplatesRequest['params'],
          options,
        ) as Promise<PagedResult>
      },
      listParams: params,
    })
    return result as ListResourceTemplatesResult
  }

  readResource(
    params: WithRequestOptions<ReadResourceRequest['params']> &
      PerRequestElicit & { allowInputRequired?: false },
  ): Promise<ReadResourceResult>
  readResource(
    params: WithRequestOptions<ReadResourceRequest['params']> &
      PerRequestElicit & { allowInputRequired: true },
  ): Promise<ReadResourceResult | InputRequiredResult>
  readResource(
    params: WithRequestOptions<ReadResourceRequest['params']> &
      PerRequestElicit & { allowInputRequired: boolean },
  ): Promise<ReadResourceResult | InputRequiredResult>
  readResource(
    params: WithRequestOptions<ReadResourceRequest['params']> & PerRequestElicit,
  ): Promise<ReadResourceResult | InputRequiredResult> {
    const { elicit, ...requestParams } = params
    const [wireParams, options] = splitRequestOptions(requestParams)
    return this.request('resources/read', wireParams, { ...options, elicit })
  }

  async listTools(params: ListParams<ListToolsRequest['params']> = {}): Promise<ListToolsResult> {
    await this.#ready
    const [, gateOptions] = splitRequestOptions(params)
    await this.#requireServerCapabilityAsync('tools', gateOptions)
    const result = (await this.#listPaged({
      method: 'tools/list',
      key: 'tools',
      send: (pageParams, options) => {
        return this.request(
          'tools/list',
          pageParams as ListToolsRequest['params'],
          options,
        ) as Promise<PagedResult>
      },
      listParams: params,
    })) as ListToolsResult
    this._cacheToolOutputSchemas(result.tools)
    return result
  }

  /** @internal */
  _cacheToolOutputSchemas(tools: ListToolsResult['tools']): void {
    for (const tool of tools) {
      if (tool.outputSchema == null) {
        this.#toolOutputSchemas.delete(tool.name)
        continue
      }
      const schema = tool.outputSchema as Schema
      this.#toolOutputSchemas.set(
        tool.name,
        createValidator(schema, { draft: inferSchemaDraft(schema), strict: false }),
      )
    }
  }

  waitForTask(params: WaitForTaskParams): Promise<CallToolResult> {
    if (!this.#extensions.has(TASKS.id)) {
      let version: ProtocolVersion
      try {
        version = this.#requireProtocol().version
      } catch (error) {
        return Promise.reject(error)
      }
      return Promise.reject(
        new MethodNotInRevisionError({
          method: 'waitForTask',
          version,
          message: `waitForTask requires the ${TASKS.id} extension; create the client with tasks: true`,
        }),
      )
    }
    this.#taskWaiter ??= new TaskWaiter({
      request: async (method, requestParams) => {
        if (method === 'tasks/get') {
          return await this.request('tasks/get', { taskId: requestParams.taskId })
        }
        if (method === 'tasks/update') {
          return await this.request('tasks/update', {
            taskId: requestParams.taskId,
            inputResponses: requestParams.inputResponses ?? {},
          })
        }
        return await this.request('tasks/cancel', { taskId: requestParams.taskId })
      },
      openListen: (filter, handlers) => this.#openListen(filter, handlers),
      fulfil: async (fulfilParams) => {
        return await this.#fulfilInputRequest(fulfilParams)
      },
      validate: (result, toolName) => this.#validateToolOutput(result, toolName),
    })
    return this.#taskWaiter.wait(params)
  }

  #validateToolOutput(result: CallToolResult, toolName: string): CallToolResult {
    const validate = this.#toolOutputSchemas.get(toolName)
    if (validate == null || result.structuredContent == null) {
      return result
    }
    const outcome = validate(result.structuredContent)
    if (outcome.issues != null) {
      throw new StructuredContentValidationError({
        toolName,
        issues: outcome.issues.map((issue) => {
          return {
            message: issue.message,
            path: issue.path?.map((segment) => {
              return typeof segment === 'object' && segment != null ? segment.key : segment
            }),
          }
        }),
      })
    }
    return result
  }

  callTool(
    params: WithRequestOptions<ToolParams<T>> &
      PerRequestElicit & { task?: undefined; allowInputRequired?: false },
  ): Promise<CallToolResult>
  callTool(
    params: WithRequestOptions<ToolParams<T>> &
      PerRequestElicit & { task?: undefined; allowInputRequired: true },
  ): Promise<CallToolResult | InputRequiredResult>
  callTool(
    params: WithRequestOptions<ToolParams<T>> &
      PerRequestElicit & { task?: undefined; allowInputRequired: boolean },
  ): Promise<CallToolResult | InputRequiredResult>
  callTool(
    params: WithRequestOptions<ToolParams<T>> &
      PerRequestElicit & { task: 'handle'; allowInputRequired?: false },
  ): Promise<CallToolResult | CreateTaskResult>
  callTool(
    params: WithRequestOptions<ToolParams<T>> &
      PerRequestElicit & { task: 'handle'; allowInputRequired: true },
  ): Promise<CallToolResult | CreateTaskResult | InputRequiredResult>
  callTool(
    params: WithRequestOptions<ToolParams<T>> &
      PerRequestElicit & { task: 'handle'; allowInputRequired: boolean },
  ): Promise<CallToolResult | CreateTaskResult | InputRequiredResult>
  async callTool(
    params: WithRequestOptions<ToolParams<T>> & PerRequestElicit & { task?: 'handle' },
  ): Promise<CallToolResult | CreateTaskResult | InputRequiredResult> {
    const { task, elicit, ...requestParams } = params
    const [wireParams, options] = splitRequestOptions(requestParams)
    const timeout = options?.timeout
    const deadline = timeout == null ? undefined : new AbortController()
    const timer =
      deadline == null
        ? undefined
        : setTimeout(() => {
            deadline.abort(
              new RequestTimeoutError({ message: `Request timed out after ${timeout}ms` }),
            )
          }, timeout)
    const signal =
      deadline == null
        ? options?.signal
        : options?.signal == null
          ? deadline.signal
          : AbortSignal.any([options.signal, deadline.signal])
    try {
      const result = await this.request('tools/call', wireParams as CallToolRequest['params'], {
        ...options,
        signal,
        elicit,
      })
      if (isInputRequiredResult(result)) return result
      if (isCreateTaskResult(result)) {
        if (task === 'handle') return result
        try {
          return await this.waitForTask({
            taskID: result.taskId,
            signal,
            toolName: params.name,
            cancelOnAbort: true,
            elicit,
          })
        } catch (error) {
          const failure = transportFailureOf(error)?.kind
          if (
            error instanceof TransportClosedError ||
            failure === 'network' ||
            failure === 'session-expired'
          ) {
            // biome-ignore lint/style/useErrorCause: the cause is passed through the params object
            throw new TaskInterruptedError({ taskID: result.taskId, cause: error })
          }
          throw error
        }
      }
      return this.#validateToolOutput(result, params.name)
    } finally {
      clearTimeout(timer)
    }
  }
}
