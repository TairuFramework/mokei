import type { Tool } from '@mokei/context-protocol'
import { readJSON } from '@sozai/json'
import {
  asType,
  createValidator,
  type FromSchema,
  type Schema,
  type Validator,
} from '@sozai/schema'

export {
  type CheckAnswerParams,
  checkAnswer,
  completeEventStream,
  type InvalidAnswerErrorParams,
  invalidAnswerError,
  isStreamItemText,
  type ReadStreamItemParams,
  readStreamItem,
} from './answer.js'
export {
  type CreateProviderRequest,
  createProviderRequest,
  type ErrorBodyFields,
  type HeaderSource,
  isAbortError,
  isContextLengthMessage,
  isRetryableKind,
  isRetryableProviderError,
  kindFromStatus,
  mapStreamErrors,
  ProviderError,
  type ProviderErrorFromResponseParams,
  type ProviderErrorKind,
  type ProviderErrorParams,
  type ProviderRequest,
  parseRetryAfter,
  providerErrorFromResponse,
  providerErrorFromTransport,
  type ToProviderErrorParams,
  toProviderError,
} from './errors.js'
export type { RequestErrorOptions } from './failure-cause.js'
export {
  DEFAULT_RETRY_POLICY,
  type RetryDelayParams,
  type RetryInfo,
  type RetryPolicy,
  type RetryStreamChatParams,
  retryDelay,
  retryStreamChat,
} from './retry.js'

const objectValidator = createValidator({ type: 'object' })

function isAnyValue(_value: unknown): _value is unknown {
  return true
}

export function tryParseJSON<T = Record<string, unknown>>(
  value: unknown,
  validator: Validator<T> = objectValidator as Validator<T>,
): T {
  let parsedValue: unknown
  if (typeof value === 'string') {
    const parsed = readJSON({ text: value, check: isAnyValue })
    if (!parsed.ok) {
      throw new Error('Failed to parse JSON string', { cause: parsed.error })
    }
    parsedValue = parsed.value
  } else {
    parsedValue = value
  }
  return asType(validator, parsedValue)
}

export type ValidationIssue = {
  message: string
  path?: ReadonlyArray<unknown>
}

export function validateWithSchema<S extends Schema, T = FromSchema<S>>(
  schema: S,
  value: unknown,
): StructuredValidationResult<T> {
  const validator = createValidator<S, T>(schema)
  const result = validator(value)
  if (result.issues == null) {
    return { success: true, data: result.value }
  }
  return {
    success: false,
    error: new StructuredOutputError({
      message: 'Validation failed',
      issues: result.issues.map((i) => ({
        message: i.message,
        path: i.path as ReadonlyArray<unknown>,
      })),
    }),
  }
}

export class StructuredOutputError extends Error {
  #issues: Array<ValidationIssue>

  constructor(params: StructuredOutputErrorParams) {
    super(params.message, { cause: params.cause })
    this.name = 'StructuredOutputError'
    this.#issues = params.issues
  }

  get issues(): Array<ValidationIssue> {
    return this.#issues
  }
}
export type StructuredOutputErrorParams = {
  message: string
  issues: Array<ValidationIssue>
  cause?: unknown
}

export type StructuredValidationResult<T> =
  { success: true; data: T } | { success: false; error: StructuredOutputError }

export type StructuredOutputParams<S extends Schema = Schema> = {
  schema: S
  name?: string
  description?: string
  strict?: boolean
}

export type StructuredOutputResult<T> = {
  data: T
  raw: string
}

export type { FromSchema, Schema }

export type Model<Raw> = {
  id: string
  raw: Raw
}

export type FunctionToolCall<Raw> = {
  name: string
  id: string
  arguments: string
  raw: Raw
}

export type ClientTextMessage = {
  source: 'client'
  role: 'system' | 'user'
  text: string
}

export type ClientToolMessage = {
  source: 'client'
  role: 'tool'
  toolCallID: string
  toolCallName: string
  text: string
}

export type ClientMessage = ClientTextMessage | ClientToolMessage

export type ServerMessage<RawMessage, RawToolCall> = {
  source: 'server'
  role: 'assistant'
  text?: string
  reasoning?: string
  toolCalls?: Array<FunctionToolCall<RawToolCall>>
  doneReason?: string
  inputTokens?: number
  outputTokens?: number
  raw: RawMessage
}

export type AggregatedMessage<RawToolCall, TStructured = unknown> = {
  source: 'aggregated'
  role: 'assistant'
  text: string
  reasoning?: string
  toolCalls: Array<FunctionToolCall<RawToolCall>>
  doneReason?: string
  inputTokens: number
  outputTokens: number
  structured?: StructuredOutputResult<TStructured>
}

export type Message<RawMessage, RawToolCall> =
  ClientMessage | ServerMessage<RawMessage, RawToolCall> | AggregatedMessage<RawToolCall>

export type MessagePart<RawMessagePart, RawToolCall> =
  | { type: 'text-delta'; raw: RawMessagePart; text: string; role?: string }
  | { type: 'reasoning-delta'; raw: RawMessagePart; reasoning: string; role?: string }
  | {
      type: 'tool-call'
      raw: RawMessagePart
      toolCalls: Array<FunctionToolCall<RawToolCall>>
      role?: string
    }
  | { type: 'unsupported'; raw: RawMessagePart }
  | {
      type: 'done'
      raw?: RawMessagePart
      reason?: string
      inputTokens: number
      outputTokens: number
      responseID?: string
      responseModel?: string
      cacheReadInputTokens?: number
      cacheWriteInputTokens?: number
      reasoningOutputTokens?: number
    }
  | { type: 'error'; raw?: RawMessagePart; error: unknown }

export type MessageAggregate<RawMessage, RawToolCall, State> = {
  message: Message<RawMessage, RawToolCall>
  state: State
}

export type RequestParams = {
  signal?: AbortSignal
}

export type EmbedParams = RequestParams & {
  model: string
  input: string | Array<string>
}

export type EmbedResponse = {
  embeddings: Array<Array<number>>
}

export type SingleReplyRequest<T> = AbortController & Promise<T>
export type StreamReplyRequest<T> = AbortController & Promise<ReadableStream<T>>
export type AnyReplyRequest<T> = SingleReplyRequest<T> | StreamReplyRequest<T>

export type SamplingParams = {
  temperature?: number
  maxTokens?: number
  topP?: number
  providerOptions?: Record<string, unknown>
}

export type ResolvedSamplingParams = {
  temperature?: number
  maxTokens?: number
  topP?: number
  providerOptions?: Record<string, unknown>
}

function stripTransportKeys(
  options: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (options == null) {
    return options
  }
  const { signal: _signal, stream: _stream, ...rest } = options
  return rest
}

export function resolveSamplingParams(
  params: SamplingParams = {},
  defaults: Pick<SamplingParams, 'temperature' | 'maxTokens' | 'topP'> = {},
): ResolvedSamplingParams {
  return {
    temperature: params.temperature ?? defaults.temperature,
    maxTokens: params.maxTokens ?? defaults.maxTokens,
    topP: params.topP ?? defaults.topP,
    providerOptions: stripTransportKeys(params.providerOptions),
  }
}

export type StreamChatParams<RawMessage, RawToolCall, RawTool> = RequestParams &
  SamplingParams & {
    model: string
    messages: Array<Message<RawMessage, RawToolCall>>
    tools?: Array<RawTool>
    output?: StructuredOutputParams
  }

export type StreamChatResponse<RawMessagePart, RawToolCall> = ReadableStream<
  MessagePart<RawMessagePart, RawToolCall>
>

export type StreamChatRequest<RawMessagePart, RawToolCall> = AbortController &
  Promise<StreamChatResponse<RawMessagePart, RawToolCall>>

export type ProviderTypes = {
  Message: unknown
  MessagePart: unknown
  Model: unknown
  Tool: unknown
  ToolCall: unknown
}

export type ProviderTelemetry = {
  providerName: string
  serverAddress?: string
  serverPort?: number
  local?: boolean
  inputTokensExcludeCache?: boolean
  syntheticToolCallIDs?: boolean
}

export type FinishReason = 'stop' | 'length' | 'content_filter' | 'tool_call' | 'error'

export function normalizeFinishReason(reason: string | undefined): FinishReason | (string & {}) {
  switch (reason) {
    case 'stop':
    case 'end_turn':
    case 'stop_sequence':
      return 'stop'
    case 'length':
    case 'max_tokens':
      return 'length'
    case 'tool_calls':
    case 'tool_use':
      return 'tool_call'
    case 'content_filter':
    case 'refusal':
      return 'content_filter'
    case 'abort':
    case undefined:
      return 'error'
    default:
      return reason
  }
}

export function telemetryFromBaseURL(providerName: string, baseURL: string): ProviderTelemetry {
  try {
    const url = new URL(baseURL)
    const serverAddress = url.hostname.replace(/^\[|\]$/g, '')
    const serverPort = url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    return { providerName, serverAddress, serverPort }
  } catch {
    return { providerName }
  }
}

export type ModelProvider<T extends ProviderTypes> = {
  telemetry?: ProviderTelemetry
  aggregateMessage: (
    parts: Array<ServerMessage<T['MessagePart'], T['ToolCall']>>,
  ) => AggregatedMessage<T['ToolCall']>
  embed: (params: EmbedParams) => Promise<EmbedResponse>
  listModels: (params?: RequestParams) => Promise<Array<Model<T['Model']>>>
  streamChat: (
    params: StreamChatParams<T['Message'], T['ToolCall'], T['Tool']>,
  ) => StreamChatRequest<T['MessagePart'], T['ToolCall']>
  toolFromMCP(tool: Tool): T['Tool']
}
