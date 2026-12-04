import type { TransportType } from '@enkaku/transport'
import type {
  CallToolResult,
  ClientCapabilities,
  ClientMessage,
  CompleteRequest,
  CompleteResult,
  CreateMessageRequest,
  CreateMessageResult,
  CreateTaskResult,
  ElicitRequest,
  ElicitResult,
  GetPromptResult,
  InitializeRequest,
  InputResponse,
  ListResourcesRequest,
  ListResourcesResult,
  ListResourceTemplatesRequest,
  ListResourceTemplatesResult,
  ListRootsRequest,
  ListRootsResult,
  LoggingLevel,
  ProtocolVersion,
  ReadResourceRequest,
  ReadResourceResult,
  Resource,
  ResourceTemplate,
  ServerMessage,
  InputSchema as ToolInputSchema,
  OutputSchema as ToolOutputSchema,
} from '@mokei/context-protocol'
import type { WithRequestOptions } from '@mokei/context-rpc'
import type { Schema } from '@sozai/schema'

import type { RequestAuth } from './auth.js'
import type { InputRequiredResult } from './mrtr.js'
import type { TaskContext } from './task-manager.js'
import type { JSONValue } from './task-store.js'

export type ServerTransport = TransportType<ClientMessage, ServerMessage>

export type ClientInitialize = InitializeRequest['params']

export type LogParams = {
  level: LoggingLevel
  data: unknown
  logger?: string
}

export type LogFunction = (params: LogParams) => void

export class MRTRNotSupportedError extends Error {
  constructor(params: MRTRNotSupportedErrorParams) {
    super(
      `${params.method} cannot be called on protocol version ${params.version}: server-initiated requests are replaced by multi round-trip requests (SEP-2322) — return \`inputRequired({ inputRequests: { <key>: { method, params } } })\` from the handler and read \`inputResponses[<key>]\` when it is re-invoked`,
      { cause: params.cause },
    )
    this.name = 'MRTRNotSupportedError'
  }
}
export type MRTRNotSupportedErrorParams = {
  method: string
  version: ProtocolVersion
  cause?: unknown
}

export class MissingRequiredClientCapabilityError extends Error {
  #requiredCapabilities: Record<string, Record<string, never>>

  constructor(params: MissingRequiredClientCapabilityErrorParams) {
    super(
      `Cannot request input "${params.key}" (${params.method}): the request's client capabilities do not declare ${Object.keys(params.requiredCapabilities).join(', ')}`,
      { cause: params.cause },
    )
    this.name = 'MissingRequiredClientCapabilityError'
    this.#requiredCapabilities = params.requiredCapabilities
  }

  get requiredCapabilities(): Record<string, Record<string, never>> {
    return this.#requiredCapabilities
  }
}
export type MissingRequiredClientCapabilityErrorParams = {
  key: string
  method: string
  requiredCapabilities: Record<string, Record<string, never>>
  cause?: unknown
}

export type ServerClient = {
  createMessage: (
    params: WithRequestOptions<CreateMessageRequest['params']>,
  ) => Promise<CreateMessageResult>
  elicit: (params: WithRequestOptions<ElicitRequest['params']>) => Promise<ElicitResult>
  listRoots: (params?: WithRequestOptions<ListRootsRequest['params']>) => Promise<ListRootsResult>
  log: LogFunction
}

export type ProgressEmitter = (params: {
  progress: number
  total?: number
  message?: string
}) => void

export type HandlerRequest<C extends Record<string, unknown> = Record<string, never>> = C & {
  client: ServerClient
  meta: Record<string, JSONValue>
  auth?: RequestAuth
  progress?: ProgressEmitter
  signal: AbortSignal
  task?: TaskContext
  clientCapabilities: ClientCapabilities
  inputResponses?: Record<string, InputResponse>
  requestState?: unknown
  mintRequestState: (payload: unknown) => string
}

export type CompleteHandler = (
  request: HandlerRequest<{ params: CompleteRequest['params'] }>,
) => CompleteResult | Promise<CompleteResult>

export type PromptHandlerReturn =
  | GetPromptResult
  | InputRequiredResult
  | Promise<GetPromptResult | InputRequiredResult>

export type GenericPromptHandler = (
  request: HandlerRequest<{ input: unknown }>,
) => PromptHandlerReturn

export type TypedPromptHandler<Arguments> = (
  request: HandlerRequest<{ input: Arguments }>,
) => PromptHandlerReturn

export type GenericPromptDefinition = {
  description: string
  argumentsSchema?: Schema
  scopes?: Array<string>
  handler: GenericPromptHandler
}

export type PromptDefinition<Arguments = Record<string, unknown>> = GenericPromptDefinition & {
  /** @internal */
  readonly _arguments?: Arguments
}

export type PromptDefinitions = Record<string, GenericPromptDefinition>

export type ListResourcesHandler = (
  request: HandlerRequest<{ params: ListResourcesRequest['params'] }>,
) => ListResourcesResult | Promise<ListResourcesResult>

export type ListResourceTemplatesHandler = (
  request: HandlerRequest<{ params: ListResourceTemplatesRequest['params'] }>,
) => ListResourceTemplatesResult | Promise<ListResourceTemplatesResult>

export type ReadResourceHandler = (
  request: HandlerRequest<{ params: ReadResourceRequest['params'] }>,
) => ReadResourceResult | InputRequiredResult | Promise<ReadResourceResult | InputRequiredResult>

export type ResourceDefinitions = {
  list?: ListResourcesHandler | Array<Resource>
  listTemplates?: ListResourceTemplatesHandler | Array<ResourceTemplate>
  read: ReadResourceHandler
  scopes?: Array<string> | ((uri: string) => Array<string>)
}

export type ResourceHandlers = {
  list: ListResourcesHandler
  listTemplates: ListResourceTemplatesHandler
  read: ReadResourceHandler
}

export type ToolHandlerReturn =
  | CallToolResult
  | InputRequiredResult
  | CreateTaskResult
  | Promise<CallToolResult | InputRequiredResult | CreateTaskResult>

export type StructuredToolHandlerReturn<Output> = Omit<CallToolResult, 'content'> & {
  content?: CallToolResult['content']
  structuredContent: Output
}

export type GenericToolHandler = (
  request: HandlerRequest<{ input: Record<string, unknown> }>,
) => ToolHandlerReturn

export type TypedToolHandler<Arguments, Output = unknown> = (
  request: HandlerRequest<{ input: Arguments }>,
) => [unknown] extends [Output]
  ? ToolHandlerReturn
  :
      | StructuredToolHandlerReturn<Output>
      | InputRequiredResult
      | CreateTaskResult
      | Promise<StructuredToolHandlerReturn<Output> | InputRequiredResult | CreateTaskResult>

export type GenericToolDefinition = {
  title?: string
  description: string
  inputSchema: ToolInputSchema
  outputSchema?: ToolOutputSchema
  scopes?: Array<string>
  handler: GenericToolHandler
}

export type ToolDefinition<Arguments = Record<string, unknown>> = GenericToolDefinition & {
  /** @internal */
  readonly _arguments?: Arguments
}

export type ToolDefinitions = Record<string, GenericToolDefinition>

export type ExtractToolTypes<T extends ToolDefinitions> = {
  [K in keyof T]: ExtractArguments<T[K]>
}

type ExtractArguments<Definition> = Definition extends { readonly _arguments?: infer Arguments }
  ? unknown extends Arguments
    ? Record<string, unknown>
    : Arguments
  : Record<string, unknown>

export type ExtractPromptTypes<T extends PromptDefinitions> = {
  [K in keyof T]: ExtractArguments<T[K]>
}

export type ExtractServerTypes<T extends { tools?: ToolDefinitions; prompts?: PromptDefinitions }> =
  {
    Tools: T['tools'] extends ToolDefinitions ? ExtractToolTypes<T['tools']> : Record<string, never>
    Prompts: T['prompts'] extends PromptDefinitions
      ? ExtractPromptTypes<T['prompts']>
      : Record<string, never>
  }
