import { DirectTransports } from '@enkaku/transport'
import {
  type ClientTransport,
  type ContextClient,
  type ContextTypes,
  capturePayload,
  type ElicitHandler,
  endSpanError,
  errorTypeOf,
  getMokeiTracer,
  type PayloadCapture,
  type PromptParams,
  resolveContentCapture,
  type TerminationReason,
  type ToolParams,
  type TraceParentFrom,
  transportFailureOf,
  type UnknownContextTypes,
} from '@mokei/context-client'
import type {
  CallToolResult,
  ClientMessage,
  ElicitResult,
  GetPromptResult,
  ServerMessage,
  Tool,
} from '@mokei/context-protocol'
import { TransportClosedError } from '@mokei/context-rpc'
import { ContextServer, type JSONValue } from '@mokei/context-server'
import { HTTPTransport, resolveClientCredentials, SessionExpiredError } from '@mokei/http-client'
import { getMokeiLogger, MokeiEventEmitter } from '@mokei/logger'
import { type SpanContext, SpanKind } from '@opentelemetry/api'
import { Disposer } from '@sozai/async'
import type { EventEmitter } from '@sozai/event'

import { startContextSpan } from './context-span.js'
import { ContextUnavailableError } from './errors.js'
import { type GatedSend, runGated } from './gate.js'
import { createHostedContext, type HostedContext } from './hosted-context.js'
import {
  createLocalToolID,
  createToolFromDefinition,
  getLocalToolName,
  isLocalToolID,
  type LocalTool,
  type LocalToolDefinition,
} from './local-tools.js'
import {
  type ContextConnectivity,
  type ContextFactory,
  ReconnectController,
  type ReconnectOptions,
  resolveReconnectOptions,
} from './reconnect.js'
import {
  ContextSubscriptions,
  type OwnsContextParams,
  type ResourceSubscriptions,
} from './subscriptions.js'
import {
  type ContextTool,
  getContextToolID,
  getContextToolInfo,
  mergeContextTools,
  sameToolDefinitions,
} from './tools.js'
import type {
  AddDirectContextParams,
  ContextHostParams,
  ContextPromptParams,
  ContextResourceSubscriptionParams,
  ContextToolNamesParams,
  ContextToolParams,
  ContextTransport,
  CreateContextParams,
  HasContextParams,
  HostElicitHandler,
  HostElicitOverride,
  HostElicitRequest,
  HostEvents,
  HTTPContextParams,
  LocalToolParams,
  NamespacedToolParams,
  RegisterHostedContextParams,
  SetContextToolsParams,
  SetupParams,
} from './types.js'

type RegistrationState = {
  transport: ContextTransport
  subscriptions: ResourceSubscriptions
  url?: string
  httpTransport?: HTTPTransport
  controller?: ReconnectController
  spanContext?: SpanContext
}

type RegisterParams = {
  transport: ContextTransport
  httpTransport?: HTTPTransport
  url?: string
  reconnect?: { options: ReconnectOptions; factory: ContextFactory }
}

type CreateControllerParams = {
  key: string
  registration: HostedContext
  state: RegistrationState
  reconnect: { options: ReconnectOptions; factory: ContextFactory }
}

type WireContextSubscriptionsParams = {
  key: string
  client: ContextClient
  transport?: ContextTransport
  httpTransport?: HTTPTransport
  url?: string
  reconnect?: { link?: SpanContext; attempt: number }
}

type CurrentToolsAfterReconnectParams = {
  key: string
  registration: HostedContext
  controller: ReconnectController | undefined
  options: { signal?: AbortSignal; timeout?: number }
}

type GatedParams<R> = {
  key: string
  registration: HostedContext
  controller: ReconnectController
  options: { signal?: AbortSignal; timeout?: number }
  request: { send: GatedSend<R>; toolName?: string }
}

function isSessionExpiry(error: unknown): boolean {
  return (
    error instanceof SessionExpiredError || transportFailureOf(error)?.kind === 'session-expired'
  )
}

export class ContextHost extends Disposer {
  #contexts: Record<string, HostedContext> = {}
  #registrations: WeakMap<HostedContext, RegistrationState> = new WeakMap()
  #connectivity?: ContextConnectivity
  #payloads?: PayloadCapture
  #parentFrom?: TraceParentFrom
  #contextSettlers = new Map<string, (reason: TerminationReason) => void>()
  #localTools: Map<string, LocalTool> = new Map()
  #events: EventEmitter<HostEvents> = new MokeiEventEmitter<HostEvents>(getMokeiLogger('host'))
  #subscriptionUnsubscribes: Map<string, Array<() => void>> = new Map()
  #elicit: HostElicitHandler | true | undefined
  #tasks: boolean
  #elicitOverride: { handler: HostElicitOverride } | undefined
  #subscriptions = new ContextSubscriptions({
    isRegistered: (key, registration) => this.#contexts[key] === registration,
    owns: (params) => this.#owns(params),
    stateOf: (registration) => this.#stateOf(registration),
    onLost: (event) => {
      this.#events.fire('resource:subscription-lost', event)
    },
  })

  get events(): EventEmitter<HostEvents> {
    return this.#events
  }

  constructor(params: ContextHostParams = {}) {
    super({
      dispose: async () => {
        await this.#disposeHost()
        await params.dispose?.()
      },
    })
    this.#elicit = params.elicit
    this.#tasks = params.tasks ?? false
    this.#payloads = params.tracing?.payloads ?? 'off'
    this.#parentFrom = params.tracing?.parentFrom
    this.#connectivity = params.connectivity
  }

  get contexts(): Record<string, HostedContext> {
    return this.#contexts
  }

  get tasksEnabled(): boolean {
    return this.#tasks
  }

  get elicitationEnabled(): boolean {
    return this.#elicit != null
  }

  handleElicitation(handler: HostElicitOverride): () => void {
    if (!this.elicitationEnabled) {
      throw new Error('Elicitation is not enabled for this host')
    }
    if (this.#elicitOverride != null) {
      throw new Error('Elicitation handler already installed')
    }
    const override = { handler }
    this.#elicitOverride = override
    return () => {
      if (this.#elicitOverride === override) {
        this.#elicitOverride = undefined
      }
    }
  }

  // biome-ignore lint/style/useConsistentMemberAccessibility: subclasses must access this protected hook
  protected createElicitHandler(params: {
    key: string
    elicit?: false
  }): ElicitHandler | undefined {
    if (!this.elicitationEnabled || params.elicit === false) {
      return undefined
    }
    return ({ params: requestParams, signal }) =>
      this.#hostElicit({ key: params.key, params: requestParams, signal })
  }

  async #hostElicit(request: HostElicitRequest): Promise<ElicitResult> {
    const override = this.#elicitOverride
    if (override != null) {
      return await override.handler(request, (options) =>
        this.#dispatchElicitation({
          ...request,
          signal: options?.signal ?? request.signal,
        }),
      )
    }
    return await this.#dispatchElicitation(request)
  }

  #perCallElicit(key: string, elicit?: HostElicitOverride): ElicitHandler | undefined {
    if (elicit == null) return undefined
    return ({ params, signal }) =>
      elicit({ key, params, signal }, (options) =>
        this.#hostElicit({ key, params, signal: options?.signal ?? signal }),
      )
  }

  async #dispatchElicitation(request: HostElicitRequest): Promise<ElicitResult> {
    if (typeof this.#elicit === 'function') {
      return this.#elicit(request)
    }
    return { action: 'decline' }
  }

  get localTools(): Map<string, LocalTool> {
    return this.#localTools
  }

  async #disposeHost(): Promise<void> {
    this.#elicitOverride = undefined
    this.#localTools.clear()
    await Promise.all(Object.keys(this.#contexts).map((key) => this.remove(key)))
  }

  hasContext(params: HasContextParams): boolean {
    return this.#contexts[params.key] != null
  }

  registerHostedContext(params: RegisterHostedContextParams): void {
    if (this.hasContext({ key: params.key })) {
      throw new Error(`Context ${params.key} already exists`)
    }
    this.#register(params.key, params.context, {
      transport: params.transport ?? 'direct',
      reconnect: params.reconnect,
    })
  }

  #register(key: string, context: HostedContext, params: RegisterParams): void {
    const state: RegistrationState = {
      transport: params.transport,
      subscriptions: { desired: new Set(), tail: Promise.resolve() },
      url: params.url,
      httpTransport: params.httpTransport,
    }
    if (params.reconnect != null) {
      state.controller = this.#createController({
        key,
        registration: context,
        state,
        reconnect: params.reconnect,
      })
    }
    this.#contexts[key] = context
    this.#registrations.set(context, state)
    state.spanContext = this.#wireContextSubscriptions({
      key,
      client: context.client,
      transport: params.transport,
      httpTransport: params.httpTransport,
      url: params.url,
    })
  }

  #createController({
    key,
    registration,
    state,
    reconnect,
  }: CreateControllerParams): ReconnectController {
    let lostSpanContext: SpanContext | undefined
    return new ReconnectController({
      key,
      options: reconnect.options,
      factory: reconnect.factory,
      connectivity: this.#connectivity,
      hooks: {
        quiesce: (error) => {
          lostSpanContext = state.spanContext
          state.spanContext = undefined
          this.#detachClient(key, 'lost')
          const transport = state.httpTransport
          transport?.setInteractive(false)
          if (transport != null && isSessionExpiry(error)) {
            void transport.dispose({ terminateSession: false }).catch(() => {})
          }
          void registration.disposer.dispose().catch(() => {})
        },
        commit: ({ parts, tools, generation, attempt }) => {
          if (this.#contexts[key] !== registration) {
            return null
          }
          const merged = mergeContextTools(key, registration.tools, tools)
          const toolsChanged = !sameToolDefinitions(registration.tools, merged)
          registration.client = parts.client
          registration.disposer = parts.disposer
          registration.tools = merged
          state.httpTransport = parts.transport
          parts.transport?.setInteractive(true)
          state.spanContext = this.#wireContextSubscriptions({
            key,
            client: parts.client,
            transport: state.transport,
            httpTransport: parts.transport,
            url: state.url,
            reconnect: { link: lostSpanContext, attempt },
          })
          lostSpanContext = undefined
          this.#subscriptions.restore({
            key,
            registration,
            state,
            client: parts.client,
            generation,
          })
          return { toolsChanged }
        },
        fail: (error) => {
          if (this.#contexts[key] !== registration) {
            return
          }
          this.#events.fire('context:failed', { key, error })
          if (this.#contexts[key] !== registration) {
            return
          }
          void this.remove(key, 'lost').catch(() => {})
        },
        emit: (name, payload) => {
          this.#events.fire(name, payload as HostEvents[typeof name])
        },
      },
    })
  }

  #detachClient(key: string, reason: TerminationReason): void {
    this.#contextSettlers.get(key)?.(reason)
    this.#contextSettlers.delete(key)
    for (const unsubscribe of this.#subscriptionUnsubscribes.get(key) ?? []) {
      unsubscribe()
    }
    this.#subscriptionUnsubscribes.delete(key)
  }

  #generationOf(registration: HostedContext): number | undefined {
    return this.#registrations.get(registration)?.controller?.generation
  }

  #owns({ key, registration, client, generation }: OwnsContextParams): boolean {
    return (
      this.#contexts[key] === registration &&
      registration.client === client &&
      this.#generationOf(registration) === generation
    )
  }

  #stateOf(registration: HostedContext): RegistrationState {
    return this.#registrations.get(registration) as RegistrationState
  }

  // biome-ignore lint/style/useConsistentMemberAccessibility: subclasses must access this protected hook
  protected reportLoss(key: string, client: ContextClient, error: Error): void {
    const registration = this.#contexts[key]
    if (registration == null || registration.client !== client) {
      return
    }
    const controller = this.#registrations.get(registration)?.controller
    if (controller?.armed) {
      controller.lose(controller.generation, error)
      return
    }
    void this.remove(key, 'lost').catch((cause: unknown) => {
      const failure = cause instanceof Error ? cause : new Error(String(cause))
      this.#events.fire('context:failed', { key, error: failure })
    })
  }

  // biome-ignore lint/style/useConsistentMemberAccessibility: subclasses must access this protected hook
  protected isReconnectArmed(key: string): boolean {
    const registration = this.#contexts[key]
    return registration != null && this.#registrations.get(registration)?.controller?.armed === true
  }

  #reportConnectionLoss(key: string, client: ContextClient, error: Error): void {
    const registration = this.#contexts[key]
    if (registration == null || registration.client !== client) {
      return
    }
    if (this.#registrations.get(registration)?.controller?.armed) {
      this.reportLoss(key, client, error)
    }
  }

  getContextKeys(): Array<string> {
    return Object.keys(this.#contexts)
  }

  getContext<T extends ContextTypes = UnknownContextTypes>(key: string): HostedContext<T> {
    const ctx = this.#contexts[key]
    if (ctx == null) {
      throw new Error(`Context ${key} does not exist`)
    }
    return ctx as unknown as HostedContext<T>
  }

  setContextTools(params: SetContextToolsParams): void {
    this.getContext(params.key).tools = params.tools
  }

  #mapContextTools(key: string, fn: (tool: ContextTool) => ContextTool): Array<ContextTool> {
    const tools = this.getContext(key).tools.map(fn)
    this.setContextTools({ key, tools })
    return tools
  }

  disableContextTools(params: ContextToolNamesParams): Array<ContextTool> {
    return this.#mapContextTools(params.key, (ct) => {
      return params.toolNames.includes(ct.tool.name) ? { ...ct, enabled: false } : ct
    })
  }

  enableContextTools(params: ContextToolNamesParams): Array<ContextTool> {
    return this.#mapContextTools(params.key, (ct) => {
      return params.toolNames.includes(ct.tool.name) ? { ...ct, enabled: true } : ct
    })
  }

  setEnabledContextTools(params: ContextToolNamesParams): Array<ContextTool> {
    return this.#mapContextTools(params.key, (ct) => {
      return params.toolNames.includes(ct.tool.name)
        ? { ...ct, enabled: true }
        : { ...ct, enabled: false }
    })
  }

  getEnabledTools(): Array<ContextTool> {
    return Object.values(this.#contexts)
      .flatMap((ctx) => ctx.tools)
      .filter((tool) => tool.enabled)
  }

  getCallableTools(): Array<Tool> {
    const tools: Array<Tool> = []

    for (const ctx of Object.values(this.#contexts)) {
      for (const ct of ctx.tools) {
        if (ct.enabled) {
          tools.push({ ...ct.tool, name: ct.id })
        }
      }
    }

    for (const [name, localTool] of this.#localTools) {
      tools.push({ ...localTool.tool, name: createLocalToolID(name) })
    }

    return tools
  }

  addLocalTool(definition: LocalToolDefinition): void {
    if (this.#localTools.has(definition.name)) {
      throw new Error(`Local tool "${definition.name}" already exists`)
    }
    this.#localTools.set(definition.name, {
      tool: createToolFromDefinition(definition),
      execute: definition.execute,
    })
  }

  addLocalTools(definitions: Array<LocalToolDefinition>): void {
    for (const def of definitions) {
      this.addLocalTool(def)
    }
  }

  removeLocalTool(name: string): boolean {
    return this.#localTools.delete(name)
  }

  hasLocalTool(name: string): boolean {
    return this.#localTools.has(name)
  }

  getLocalTool(name: string): LocalTool | undefined {
    return this.#localTools.get(name)
  }

  createContext<T extends ContextTypes = UnknownContextTypes>(
    params: CreateContextParams,
  ): ContextClient<T> {
    const { key, elicit, ...hostedParams } = params
    if (this.#contexts[key] != null) {
      throw new Error(`Context ${key} already exists`)
    }

    const context = createHostedContext<T>({
      ...hostedParams,
      tasks: hostedParams.tasks ?? this.#tasks,
      elicit: this.createElicitHandler({ key, elicit }),
    })
    this.#register(key, context as unknown as HostedContext, {
      transport: params.transport instanceof HTTPTransport ? 'http' : 'direct',
      httpTransport: params.transport instanceof HTTPTransport ? params.transport : undefined,
    })
    return context.client
  }

  addDirectContext<T extends ContextTypes = UnknownContextTypes>(
    params: AddDirectContextParams,
  ): ContextClient<T> {
    const { key, config, tools, protocolVersion, elicit } = params
    if (this.#contexts[key] != null) {
      throw new Error(`Context ${key} already exists`)
    }

    const build = (initialTools?: Array<ContextTool>): HostedContext<T> => {
      const transports = new DirectTransports<ServerMessage, ClientMessage>()
      const server = new ContextServer({ ...config, transport: transports.server })
      return createHostedContext<T>({
        transport: transports.client,
        tools: initialTools,
        protocolVersion,
        tasks: this.#tasks,
        elicit: this.createElicitHandler({ key, elicit }),
        dispose: async () => {
          await Promise.all([server.dispose(), transports.client.dispose()])
        },
      })
    }
    const options = resolveReconnectOptions(params.reconnect)
    const context = build(tools)
    this.#register(key, context as unknown as HostedContext, {
      transport: 'direct',
      reconnect:
        options == null
          ? undefined
          : {
              options,
              factory: async () => {
                const { client, disposer } = build()
                return { client: client as unknown as ContextClient, disposer }
              },
            },
    })
    this.#events.fire('context:added', { key })
    return context.client
  }

  async addHTTPContext<T extends ContextTypes = UnknownContextTypes>(
    params: HTTPContextParams,
  ): Promise<ContextClient<T>> {
    const { key, url, headers, auth, timeout, protocolVersion, runtime, elicit } = params
    const { fetchMiddleware, oauthClientCredentials } = resolveClientCredentials(params)

    if (this.#contexts[key] != null) {
      throw new Error(`Context ${key} already exists`)
    }

    const build = (interactive?: boolean) => {
      const transport = new HTTPTransport({
        url,
        headers,
        auth,
        timeout,
        fetchMiddleware,
        runtime,
        interactive,
      })
      const context = createHostedContext<T>({
        transport: transport as ClientTransport,
        protocolVersion,
        tasks: this.#tasks,
        oauthClientCredentials,
        elicit: this.createElicitHandler({ key, elicit }),
      })
      return { transport, context }
    }
    const options = resolveReconnectOptions(params.reconnect)
    const { transport, context } = build()

    this.#register(key, context as unknown as HostedContext, {
      transport: 'http',
      httpTransport: transport,
      url,
      reconnect:
        options == null
          ? undefined
          : {
              options,
              factory: async () => {
                const candidate = build(false)
                return {
                  client: candidate.context.client as unknown as ContextClient,
                  disposer: candidate.context.disposer,
                  transport: candidate.transport,
                }
              },
            },
    })
    this.#events.fire('context:added', { key })

    return context.client
  }

  #wireContextSubscriptions({
    key,
    client,
    transport = 'direct',
    httpTransport,
    url,
    reconnect,
  }: WireContextSubscriptionsParams): SpanContext {
    const span = startContextSpan({
      key,
      client,
      transport,
      httpTransport,
      url,
      payloads: this.#payloads,
      parentFrom: this.#parentFrom,
      reconnect,
    })
    this.#contextSettlers.set(key, span.settle)
    const unsubscribes = [
      client.events.on('initialized', span.onInitialized),
      client.events.on('closed', ({ error }) => {
        this.reportLoss(
          key,
          client,
          error ?? new TransportClosedError({ message: 'Context client closed' }),
        )
      }),
      client.events.on('toolsListChanged', () => {
        void this.#onListChanged(key, 'tools')
      }),
      client.events.on('promptsListChanged', () => {
        void this.#onListChanged(key, 'prompts')
      }),
      client.events.on('resourcesListChanged', () => {
        void this.#onListChanged(key, 'resources')
      }),
      client.events.on('resourceUpdated', ({ uri }) => {
        this.#events.fire('resource:updated', { key, uri })
      }),
      client.events.on('elicitationComplete', ({ elicitationId }) => {
        this.#events.fire('elicitation:complete', { key, elicitationId })
      }),
    ]
    if (httpTransport != null) {
      unsubscribes.push(
        httpTransport.connectionEvents.on('connection', (event) => {
          if (event.type === 'failed') {
            this.#reportConnectionLoss(key, client, event.error)
          } else if (event.type === 'session-expired') {
            this.#reportConnectionLoss(key, client, new SessionExpiredError())
          }
        }),
      )
    }
    this.#subscriptionUnsubscribes.set(key, unsubscribes)
    return span.spanContext
  }

  async #onListChanged(key: string, kind: 'tools' | 'prompts' | 'resources'): Promise<void> {
    const registration = this.#contexts[key]
    if (registration == null) {
      return
    }
    const client = registration.client
    const generation = this.#generationOf(registration)
    try {
      if (kind === 'tools') {
        await this.#refreshContextTools(key)
      } else if (kind === 'prompts') {
        await client.listPrompts()
      } else {
        await client.listResources()
      }
    } catch {}
    if (!this.#owns({ key, registration, client, generation })) {
      return
    }
    this.#events.fire(`${kind}:changed`, { key })
  }

  async #refreshContextTools(key: string): Promise<void> {
    const registration = this.#contexts[key]
    if (registration == null) {
      return
    }
    const client = registration.client
    const generation = this.#generationOf(registration)
    const { tools } = await client.listTools()
    if (!this.#owns({ key, registration, client, generation })) {
      return
    }
    registration.tools = mergeContextTools(key, registration.tools, tools)
  }

  async setup(params: SetupParams): Promise<Array<ContextTool>> {
    const { key, enableTools = true, ...listOptions } = params
    const registration = this.getContext(key)
    const controller = this.#registrations.get(registration)?.controller
    if (controller?.armed && controller.state === 'reconnecting') {
      return await this.#currentToolsAfterReconnect({
        key,
        registration,
        controller,
        options: listOptions,
      })
    }
    const client = registration.client
    const generation = controller?.generation
    const superseded = () => controller != null && controller.generation !== generation
    let tools: Array<Tool>
    try {
      ;({ tools } = await client.listTools(listOptions))
    } catch (err) {
      if (this.#contexts[key] !== registration) {
        throw new Error(`Context ${key} was removed during setup`, { cause: err })
      }
      if (superseded()) {
        return await this.#currentToolsAfterReconnect({
          key,
          registration,
          controller,
          options: listOptions,
        })
      }
      throw err
    }
    if (this.#contexts[key] !== registration) {
      throw new Error(`Context ${key} was removed during setup`)
    }
    if (registration.client !== client || superseded()) {
      return await this.#currentToolsAfterReconnect({
        key,
        registration,
        controller,
        options: listOptions,
      })
    }
    const enabledTools = typeof enableTools === 'function' ? await enableTools(tools) : enableTools
    const contextTools = tools.map((tool: Tool) => {
      const enabled =
        typeof enabledTools === 'boolean' ? enabledTools : enabledTools.includes(tool.name)
      return { id: getContextToolID(key, tool.name), tool, enabled }
    })
    if (this.#contexts[key] !== registration) {
      throw new Error(`Context ${key} was removed during setup`)
    }
    if (registration.client !== client || superseded()) {
      return await this.#currentToolsAfterReconnect({
        key,
        registration,
        controller,
        options: listOptions,
      })
    }
    registration.tools = contextTools
    controller?.arm()
    return contextTools
  }

  async #currentToolsAfterReconnect({
    key,
    registration,
    controller,
    options,
  }: CurrentToolsAfterReconnectParams): Promise<Array<ContextTool>> {
    if (controller != null && controller.state === 'reconnecting') {
      const budget = Math.min(controller.gateTimeoutMs, options.timeout ?? Number.POSITIVE_INFINITY)
      try {
        await controller.waitForGate({ signal: options.signal, deadline: Date.now() + budget })
      } catch (err) {
        if (this.#contexts[key] !== registration) {
          throw new Error(`Context ${key} was removed during setup`, { cause: err })
        }
        throw err
      }
    }
    if (this.#contexts[key] !== registration) {
      throw new Error(`Context ${key} was removed during setup`)
    }
    return registration.tools
  }

  async remove(key: string, reason: TerminationReason = 'stopped'): Promise<void> {
    const ctx = this.#contexts[key]
    if (ctx == null) {
      return
    }
    delete this.#contexts[key]
    this.#registrations
      .get(ctx)
      ?.controller?.abort(new Error(`Context ${key} was removed (${reason})`))
    this.#detachClient(key, reason)

    await ctx.disposer.dispose()
    this.#events.fire('context:removed', { key })
  }

  subscribeResource(params: ContextResourceSubscriptionParams): Promise<void> {
    const { key, uri, signal } = params
    return this.#subscriptions.subscribe({ key, registration: this.getContext(key), uri, signal })
  }

  unsubscribeResource(params: ContextResourceSubscriptionParams): Promise<void> {
    const { key, uri, signal } = params
    return this.#subscriptions.unsubscribe({ key, registration: this.getContext(key), uri, signal })
  }

  getPrompt<T extends ContextTypes = UnknownContextTypes>(
    params: ContextPromptParams<T>,
  ): Promise<GetPromptResult> {
    const { key, elicit, ...promptParams } = params
    const registration = this.getContext<T>(key)
    const send = (client: ContextClient<T>, timeout: number | undefined) =>
      client.getPrompt({
        ...(promptParams as PromptParams<T>),
        ...(timeout === undefined ? {} : { timeout }),
        elicit: this.#perCallElicit(key, elicit),
      })
    const controller = this.#registrations.get(registration as unknown as HostedContext)?.controller
    if (controller == null) {
      return send(registration.client, promptParams.timeout)
    }
    return this.#gated({
      key,
      registration: registration as unknown as HostedContext,
      controller,
      options: promptParams,
      request: { send: send as unknown as GatedSend<GetPromptResult> },
    })
  }

  callTool<T extends ContextTypes = UnknownContextTypes>(
    params: ContextToolParams<T>,
  ): Promise<CallToolResult> {
    const { key, elicit, ...toolParams } = params
    const registration = this.getContext<T>(key)
    const send = (client: ContextClient<T>, timeout: number | undefined) =>
      client.callTool({
        ...(toolParams as ToolParams<T>),
        ...(timeout === undefined ? {} : { timeout }),
        elicit: this.#perCallElicit(key, elicit),
      })
    const controller = this.#registrations.get(registration as unknown as HostedContext)?.controller
    if (controller == null) {
      return send(registration.client, toolParams.timeout)
    }
    return this.#gated({
      key,
      registration: registration as unknown as HostedContext,
      controller,
      options: toolParams,
      request: {
        send: send as unknown as GatedSend<CallToolResult>,
        toolName: toolParams.name as string,
      },
    })
  }

  #gated<R>({ key, registration, controller, options, request }: GatedParams<R>): Promise<R> {
    return runGated({
      key,
      registration,
      controller,
      isRegistered: () => this.#contexts[key] === registration,
      options,
      request,
    })
  }

  callNamespacedTool(params: NamespacedToolParams): Promise<CallToolResult> {
    const { id, arguments: args = {}, _meta, signal, timeout, traceAttributes, elicit } = params

    if (isLocalToolID(id)) {
      return this.callLocalTool({
        name: getLocalToolName(id),
        arguments: args,
        _meta: _meta as Record<string, JSONValue> | undefined,
        signal,
        traceAttributes,
      })
    }

    const [key, name] = getContextToolInfo(id)
    return this.callTool({
      key,
      name,
      arguments: args,
      _meta,
      signal,
      timeout,
      traceAttributes,
      elicit,
    }).catch((error: unknown) => {
      if (error instanceof ContextUnavailableError) {
        return { isError: true, content: [{ type: 'text' as const, text: error.message }] }
      }
      throw error
    })
  }

  async callLocalTool(params: LocalToolParams): Promise<CallToolResult> {
    const { name, arguments: args = {}, _meta, signal, traceAttributes } = params

    const localTool = this.#localTools.get(name)
    if (localTool == null) {
      throw new Error(`Local tool "${name}" does not exist`)
    }
    if (signal?.aborted) {
      throw signal.reason
    }

    const capture = resolveContentCapture(this.#payloads)
    const span = getMokeiTracer('host').startSpan(`execute_tool ${name}`, {
      kind: SpanKind.INTERNAL,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': name,
        'gen_ai.tool.type': 'function',
        ...(localTool.tool.description === undefined
          ? {}
          : { 'gen_ai.tool.description': localTool.tool.description }),
        ...traceAttributes,
      },
    })
    const recording = span.isRecording()
    const setContent = (key: string, value: unknown): void => {
      const captured = capturePayload(value, capture)
      if (captured === undefined) return
      span.setAttribute(key, captured.payload)
      if (captured.truncated) span.setAttribute('mokei.payload.truncated', true)
    }
    if (recording) setContent('gen_ai.tool.call.arguments', args)
    try {
      const result = await localTool.execute({ input: args, meta: _meta ?? {}, signal })
      if (result.isError === true) {
        endSpanError({ span, errorType: 'tool_error' })
      } else {
        if (recording) setContent('gen_ai.tool.call.result', result)
        span.end()
      }
      return result
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      endSpanError({ span, errorType: errorTypeOf(error), message: errorMessage, capture })
      return {
        content: [{ type: 'text' as const, text: errorMessage }],
        isError: true,
      }
    }
  }
}
