import type {
  ContextTypes,
  ListParams,
  PayloadCapture,
  PromptParams,
  ToolParams,
  TraceParentFrom,
  UnknownContextTypes,
} from '@mokei/context-client'
import type {
  ElicitRequest,
  ElicitResult,
  Metadata,
  ProtocolVersion,
} from '@mokei/context-protocol'
import type { WithRequestOptions } from '@mokei/context-rpc'
import type { JSONValue, ServerConfig } from '@mokei/context-server'
import type {
  ClientCredentialsConfig,
  FetchMiddleware,
  HTTPAuthOptions,
  Runtime,
} from '@mokei/http-client'

import type { CreateHostedContextParams, HostedContext } from './hosted-context.js'
import type {
  ContextConnectivity,
  ContextFactory,
  ReconnectEvents,
  ReconnectOptions,
} from './reconnect.js'
import type { ContextTool, EnableToolsArg } from './tools.js'

export type ContextTransport = 'stdio' | 'http' | 'direct'

export type SetupParams = ListParams<{
  key: string
  enableTools?: EnableToolsArg
}>

export type SetContextToolsParams = {
  key: string
  tools: Array<ContextTool>
}

export type ContextToolNamesParams = {
  key: string
  toolNames: Array<string>
}

export type PerCallElicit = { elicit?: HostElicitOverride }

export type ContextPromptParams<T extends ContextTypes = UnknownContextTypes> = WithRequestOptions<
  PromptParams<T>
> &
  PerCallElicit & { key: string }

export type ContextToolParams<T extends ContextTypes = UnknownContextTypes> = WithRequestOptions<
  ToolParams<T>
> &
  PerCallElicit & { key: string }

export type NamespacedToolParams = WithRequestOptions<{
  id: string
  arguments?: Record<string, unknown>
  _meta?: Metadata
}> &
  PerCallElicit

export type LocalToolParams = {
  name: string
  arguments?: Record<string, unknown>
  _meta?: Record<string, JSONValue>
  signal?: AbortSignal
  traceAttributes?: Record<string, string>
}

export type CreateContextParams = Omit<CreateHostedContextParams, 'elicit'> & {
  key: string
  elicit?: false
}

export type HostElicitRequest = {
  key: string
  params: ElicitRequest['params']
  signal: AbortSignal
}

export type HostElicitHandler = (request: HostElicitRequest) => ElicitResult | Promise<ElicitResult>

export type ElicitFallback = (options?: { signal?: AbortSignal }) => Promise<ElicitResult>

export type HostElicitOverride = (
  request: HostElicitRequest,
  fallback: ElicitFallback,
) => ElicitResult | Promise<ElicitResult>

export type ContextHostParams = {
  dispose?: () => Promise<void>
  elicit?: HostElicitHandler | true
  tasks?: boolean
  tracing?: { payloads?: PayloadCapture; parentFrom?: TraceParentFrom }
  connectivity?: ContextConnectivity
}

export type HasContextParams = { key: string }

export type ContextResourceSubscriptionParams = {
  key: string
  uri: string
  signal?: AbortSignal
}

export type RegisterHostedContextParams = {
  key: string
  context: HostedContext
  transport?: ContextTransport
  reconnect?: { options: ReconnectOptions; factory: ContextFactory }
}

export type HostEvents = {
  'context:added': { key: string }
  'context:removed': { key: string }
  'context:failed': { key: string; error: Error }
  'context:reconnecting': ReconnectEvents['context:reconnecting']
  'context:reconnected': ReconnectEvents['context:reconnected']
  'resource:subscription-lost': { key: string; uri: string; error: Error }
  'tools:changed': { key: string }
  'prompts:changed': { key: string }
  'resources:changed': { key: string }
  'resource:updated': { key: string; uri: string }
  'elicitation:complete': { key: string; elicitationId: string }
}

export type AddDirectContextParams = {
  key: string
  config: ServerConfig
  tools?: Array<ContextTool>
  elicit?: false
  protocolVersion?: ProtocolVersion | 'auto'
  reconnect?: boolean | ReconnectOptions
}

export type HTTPContextParams = {
  key: string
  elicit?: false
  url: string
  headers?: Record<string, string>
  auth?: HTTPAuthOptions
  timeout?: number
  protocolVersion?: ProtocolVersion | 'auto'
  fetchMiddleware?: FetchMiddleware
  clientCredentials?: ClientCredentialsConfig
  runtime?: Runtime
  reconnect?: boolean | ReconnectOptions
}
