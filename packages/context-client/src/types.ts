import type { TransportType } from '@enkaku/transport'
import type {
  ClientMessage,
  CreateMessageRequest,
  CreateMessageResult,
  ElicitRequest,
  ElicitResult,
  ExtensionDefinition,
  Implementation,
  LoggingLevel,
  Metadata,
  ProtocolVersion,
  Root,
  ServerMessage,
} from '@mokei/context-protocol'
import type { RequestOptions } from '@mokei/context-rpc'
import { splitRequestOptions } from '@mokei/context-rpc'

import type { ClientTracing } from './client-tracing.js'

export type ClientTransport = TransportType<ServerMessage, ClientMessage>

export type ListOptions = RequestOptions & {
  maxPages?: number
}

export type ListParams<Params> = Params & ListOptions

export function splitListOptions<Params>(
  params: ListParams<Params>,
): [Params, ListOptions & RequestOptions] {
  const { maxPages, ...rest } = params as ListParams<Record<string, unknown>>
  const [wireParams, options] = splitRequestOptions(rest)
  return [wireParams as Params, { ...options, maxPages }]
}

export type ClientHandlerRequest<Params = Record<string, never>> = {
  params: Params
  signal: AbortSignal
}

export type ElicitHandler = (
  request: ClientHandlerRequest<ElicitRequest['params']>,
) => ElicitResult | Promise<ElicitResult>

export type PerRequestElicit = { elicit?: ElicitHandler }

export type CreateMessageHandler = (
  request: ClientHandlerRequest<CreateMessageRequest['params']>,
) => CreateMessageResult | Promise<CreateMessageResult>

export type ListRootsHandler = (
  request: Omit<ClientHandlerRequest, 'params'>,
) => Array<Root> | Promise<Array<Root>>

export type ResourceSubscriptionParams = {
  uri: string
  signal?: AbortSignal
  timeout?: number
}

export type ContextTypes = {
  Prompts?: Record<string, Record<string, unknown> | never>
  Tools?: Record<string, Record<string, unknown>>
}

export type UnknownContextTypes = {
  Prompts: Record<string, Record<string, unknown>>
  Tools: Record<string, Record<string, unknown>>
}

type NamedParams<M> = {
  [K in keyof M & string]: {
    name: K
    arguments: M[K] extends undefined ? never : M[K]
    _meta?: Metadata
  }
}[keyof M & string]

export type PromptParams<T extends ContextTypes> = NamedParams<T['Prompts']>

export type ToolParams<T extends ContextTypes> = NamedParams<T['Tools']>

export type ClientParams = {
  tasks?: boolean
  oauthClientCredentials?: boolean
  extensions?: ReadonlyArray<
    ExtensionDefinition | { definition: ExtensionDefinition; settings?: Record<string, unknown> }
  >
  /** @internal */
  _extensions?: ReadonlyArray<{
    definition: ExtensionDefinition
    settings?: Record<string, unknown>
  }>
  /** @internal */
  _registry?: ReadonlyArray<ExtensionDefinition>
  tracing?: ClientTracing
  protocolVersion: ProtocolVersion | 'auto'
  clientInfo?: Implementation
  createMessage?: CreateMessageHandler
  elicit?: ElicitHandler
  listMaxPages?: number
  listRoots?: Array<Root> | ListRootsHandler
  logLevel?: LoggingLevel
  inputRequired?: { autoFulfill?: boolean; maxRounds?: number }
  maxConcurrentRequests?: number
  maxQueuedRequests?: number
  onError?: (error: Error) => void
  requestTimeout?: number
  setupTimeout?: number
  transport: ClientTransport
}
