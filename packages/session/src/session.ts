import {
  type PayloadCapture,
  resolveContentCapture,
  type TraceParentFrom,
} from '@mokei/context-client'
import type { CallToolResult, Tool } from '@mokei/context-protocol'
import type {
  ContextHost,
  ContextTool,
  EnableToolsArg,
  HostElicitHandler,
  HostedContext,
  HTTPContextParams,
  LocalToolDefinition,
} from '@mokei/host'
import { ContextHost as DefaultContextHost } from '@mokei/host'
import { getMokeiLogger, MokeiEventEmitter } from '@mokei/logger'
import type {
  AggregatedMessage,
  FunctionToolCall,
  Message,
  MessagePart,
  ModelProvider,
  ProviderTypes,
  RetryInfo,
  RetryPolicy,
  SamplingParams,
  ServerMessage,
  StreamChatParams,
  StreamChatRequest,
} from '@mokei/model-provider'
import { retryStreamChat } from '@mokei/model-provider'
import { Disposer, raceSignal } from '@sozai/async'
import type { EventEmitter } from '@sozai/event'
import { fromStream } from '@sozai/generator'
import { readJSON } from '@sozai/json'

import type { JSONValue } from './agent-types.js'
import { traceStreamChat } from './inference-tracing.js'

export type ExecuteToolCallParams<T extends ProviderTypes = ProviderTypes> = {
  toolCall: FunctionToolCall<T['ToolCall']>
  _meta?: Record<string, JSONValue>
  signal?: AbortSignal
  timeout?: number
  traceAttributes?: Record<string, string>
  syntheticToolCallIDs?: boolean
}

export type AddHTTPContextParams = HTTPContextParams & {
  signal?: AbortSignal
  enableTools?: EnableToolsArg
}

export type ChatRetryParams = {
  retry?: RetryPolicy | false
  onRetry?: (info: RetryInfo) => void
}

export type ChatParams<T extends ProviderTypes = ProviderTypes> = SamplingParams &
  ChatRetryParams & {
    provider: string | ModelProvider<T>
    model: string
    messages: Array<Message<T['MessagePart'], T['ToolCall']>>
    tools?: Array<T['Tool']>
    signal?: AbortSignal
    abortActiveRequest?: boolean
  }

export type StreamChatTurnParams<T extends ProviderTypes = ProviderTypes> = SamplingParams &
  ChatRetryParams & {
    provider: string | ModelProvider<T>
    model: string
    messages: Array<Message<T['MessagePart'], T['ToolCall']>>
    tools?: Array<T['Tool']>
    toolDefinitions?: Array<Tool>
    signal?: AbortSignal
  }

export type SessionTracing = {
  payloads?: PayloadCapture
  parentFrom?: TraceParentFrom
}

export type ChatTurn<P extends ProviderTypes = ProviderTypes> = AsyncGenerator<
  MessagePart<P['MessagePart'], P['ToolCall']>,
  AggregatedMessage<P['ToolCall']>,
  unknown
>

export type ContextAddedEvent = {
  key: string
  tools: Array<ContextTool>
}

export type ContextRemovedEvent = {
  key: string
}

export type ProviderRetryEvent = RetryInfo & {
  provider?: string
  model: string
}

export type SessionEvents<T extends ProviderTypes = ProviderTypes> = {
  'context-added': ContextAddedEvent
  'context-removed': ContextRemovedEvent
  'message-part': MessagePart<T['MessagePart'], T['ToolCall']>
  'provider-retry': ProviderRetryEvent
}

export type SessionParams<T extends ProviderTypes = ProviderTypes> = {
  providers?: Record<string, ModelProvider<T>>
  contextHost?: ContextHost
  elicit?: HostElicitHandler | true
  tasks?: boolean
  localTools?: Array<LocalToolDefinition>
  tracing?: SessionTracing
  retry?: RetryPolicy | false
}

function chunkToServerMessage<M, C>(chunk: MessagePart<M, C>): ServerMessage<M, C> | null {
  switch (chunk.type) {
    case 'tool-call':
      return {
        source: 'server',
        role: 'assistant',
        toolCalls: chunk.toolCalls,
        raw: chunk.raw as M,
      }
    case 'text-delta':
      return {
        source: 'server',
        role: 'assistant',
        text: chunk.text,
        raw: chunk.raw as M,
      }
    case 'reasoning-delta':
      return {
        source: 'server',
        role: 'assistant',
        reasoning: chunk.reasoning,
        raw: chunk.raw as M,
      }
    case 'done':
      return {
        source: 'server',
        role: 'assistant',
        doneReason: chunk.reason,
        inputTokens: chunk.inputTokens,
        outputTokens: chunk.outputTokens,
        raw: chunk.raw as M,
      }
    default:
      return null
  }
}

function isToolArguments(value: unknown): value is Record<string, unknown> | null {
  return typeof value === 'object' && !Array.isArray(value)
}

function parseToolArguments(text: string): Record<string, unknown> | undefined {
  if (text.trim() === '') return undefined
  const args = readJSON({ text, check: isToolArguments })
  if (args.ok) return args.value ?? undefined
  throw args.error.data.problem === 'syntax'
    ? new SyntaxError('Tool call arguments are not valid JSON')
    : new TypeError('Tool call arguments must be a JSON object')
}

export class Session<T extends ProviderTypes = ProviderTypes> extends Disposer {
  #activeChatRequest: StreamChatRequest<T['MessagePart'], T['ToolCall']> | null = null
  #events: EventEmitter<SessionEvents<T>>
  #contextHost: ContextHost
  #providers: Map<string, ModelProvider<T>>
  #retry: RetryPolicy | false | undefined
  #tracing: SessionTracing | undefined

  constructor(params: SessionParams<T> = {}) {
    if (params.contextHost && (params.elicit != null || params.tasks != null)) {
      throw new Error('Cannot provide both contextHost and elicit or tasks')
    }
    super({
      dispose: async () => {
        await this.#contextHost.dispose()
      },
    })
    this.#events = new MokeiEventEmitter(getMokeiLogger('session'))
    this.#contextHost =
      params.contextHost ??
      new DefaultContextHost({
        elicit: params.elicit,
        tasks: params.tasks,
        tracing: params.tracing,
      })
    this.#tracing = params.tracing
    this.#retry = params.retry
    this.#providers = new Map(Object.entries(params.providers ?? {}))

    if (params.localTools) {
      this.#contextHost.addLocalTools(params.localTools)
    }
  }

  get activeChatRequest(): StreamChatRequest<T['MessagePart'], T['ToolCall']> | null {
    return this.#activeChatRequest
  }

  get contextHost(): ContextHost {
    return this.#contextHost
  }

  get payloadCapture(): PayloadCapture {
    return resolveContentCapture(this.#tracing?.payloads)
  }

  get events(): EventEmitter<SessionEvents<T>> {
    return this.#events
  }

  get providers(): Map<string, ModelProvider<T>> {
    return this.#providers
  }

  async #setupHTTPContext(params: AddHTTPContextParams): Promise<Array<ContextTool>> {
    const { enableTools, signal: _signal, ...contextParams } = params
    const { key } = contextParams
    const client = await this.#contextHost.addHTTPContext(contextParams)
    let registration: HostedContext | undefined
    try {
      const registered = this.#contextHost.getContext(key)
      registration = registered.client === client ? registered : undefined
    } catch {
      registration = undefined
    }
    try {
      const tools = await this.#contextHost.setup({ key, enableTools, signal: params.signal })
      this.#events.fire('context-added', { key, tools })
      return tools
    } catch (err) {
      let stillOurs = false
      try {
        stillOurs = registration != null && this.#contextHost.getContext(key) === registration
      } catch {
        stillOurs = false
      }
      if (stillOurs) {
        await this.#contextHost.remove(key).catch(() => {})
      }
      throw err
    }
  }

  addHTTPContext(params: AddHTTPContextParams): Promise<Array<ContextTool>> {
    if (!params.signal) {
      return this.#setupHTTPContext(params)
    }
    return raceSignal(this.#setupHTTPContext(params), params.signal)
  }

  async removeContext(key: string): Promise<boolean> {
    const exists = this.#contextHost.getContextKeys().includes(key)
    if (!exists) {
      return false
    }
    await this.#contextHost.remove(key)
    this.#events.fire('context-removed', { key })
    return true
  }

  addLocalTool(definition: LocalToolDefinition): void {
    this.#contextHost.addLocalTool(definition)
  }

  addLocalTools(definitions: Array<LocalToolDefinition>): void {
    this.#contextHost.addLocalTools(definitions)
  }

  removeLocalTool(name: string): boolean {
    return this.#contextHost.removeLocalTool(name)
  }

  addProvider<P extends T = T>(key: string, provider: ModelProvider<P>): void {
    if (this.#providers.has(key)) {
      throw new Error(`Provider with key ${key} already exists`)
    }
    this.#providers.set(key, provider as unknown as ModelProvider<T>)
  }

  getProvider<P extends T = T>(key: string): ModelProvider<P> {
    const provider = this.#providers.get(key)
    if (provider == null) {
      throw new Error(`Provider with key ${key} does not exist`)
    }
    return provider as unknown as ModelProvider<P>
  }

  removeProvider(key: string): void {
    this.#providers.delete(key)
  }

  getToolsForProvider<P extends T = T>(provider: ModelProvider<P>): Array<P['Tool']> {
    return this.#contextHost.getCallableTools().map(provider.toolFromMCP)
  }

  #streamChat<P extends T>(
    provider: ModelProvider<P>,
    params: StreamChatTurnParams<P>,
  ): StreamChatRequest<P['MessagePart'], P['ToolCall']> {
    const { provider: _provider, toolDefinitions, retry = this.#retry, onRetry, ...rest } = params
    let tools = params.tools
    let definitions = toolDefinitions
    if (tools == null) {
      definitions = this.#contextHost.getCallableTools()
      tools = definitions.map(provider.toolFromMCP)
    }
    const request: StreamChatParams<P['Message'], P['ToolCall'], P['Tool']> = { ...rest, tools }
    return traceStreamChat({
      telemetry: provider.telemetry,
      request,
      tools: definitions,
      capture: resolveContentCapture(this.#tracing?.payloads),
      start: ({ recordRetry }) =>
        retryStreamChat({
          start: () => provider.streamChat(request),
          policy: retry,
          signal: request.signal,
          onRetry: (info) => {
            recordRetry(info)
            this.#events.fire('provider-retry', {
              ...info,
              provider: provider.telemetry?.providerName,
              model: request.model,
            })
            onRetry?.(info)
          },
        }),
    })
  }

  resolveProvider<P extends T = T>(provider: string | ModelProvider<P>): ModelProvider<P> {
    return typeof provider === 'string' ? this.getProvider<P>(provider) : provider
  }

  async *streamChatTurn<P extends T = T>(params: StreamChatTurnParams<P>): ChatTurn<P> {
    const provider = this.resolveProvider(params.provider)
    const stream = await this.#streamChat(provider, params)

    const messageParts: Array<ServerMessage<P['MessagePart'], P['ToolCall']>> = []

    for await (const chunk of fromStream(stream)) {
      this.#events.fire('message-part', chunk)

      if (chunk.type === 'error') {
        throw chunk.error
      }

      const serverMessage = chunkToServerMessage(chunk)
      if (serverMessage != null) {
        messageParts.push(serverMessage)
      }

      yield chunk
    }

    return provider.aggregateMessage(messageParts)
  }

  async chat<P extends T = T>(params: ChatParams<P>): Promise<AggregatedMessage<P['ToolCall']>> {
    if (this.#activeChatRequest != null) {
      if (params.abortActiveRequest) {
        this.#activeChatRequest.abort()
      } else {
        throw new Error('A chat request is already active')
      }
    }

    const { abortActiveRequest: _abortActiveRequest, ...turnParams } = params
    const provider = this.resolveProvider(params.provider)
    const request = this.#streamChat(provider, turnParams)
    this.#activeChatRequest = request
    try {
      const stream = await request

      const messageParts: Array<ServerMessage<P['MessagePart'], P['ToolCall']>> = []

      for await (const chunk of fromStream(stream)) {
        this.#events.fire('message-part', chunk)

        if (chunk.type === 'error') {
          throw chunk.error
        }

        const serverMessage = chunkToServerMessage(chunk)
        if (serverMessage != null) {
          messageParts.push(serverMessage)
        }
      }

      return provider.aggregateMessage(messageParts)
    } finally {
      if (this.#activeChatRequest === request) {
        this.#activeChatRequest = null
      }
    }
  }

  executeToolCall<P extends T = T>(params: ExecuteToolCallParams<P>): Promise<CallToolResult> {
    const { toolCall, _meta, signal, timeout, traceAttributes, syntheticToolCallIDs } = params
    return this.#contextHost.callNamespacedTool({
      id: toolCall.name,
      arguments: parseToolArguments(toolCall.arguments),
      _meta,
      signal,
      timeout,
      traceAttributes: {
        ...(syntheticToolCallIDs === true ? {} : { 'gen_ai.tool.call.id': toolCall.id }),
        ...traceAttributes,
      },
    })
  }
}
