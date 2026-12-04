import type { CallToolResult, ElicitResult } from '@mokei/context-protocol'
import type { ContextTool, HostElicitRequest } from '@mokei/host'
import type {
  FunctionToolCall,
  Message,
  ModelProvider,
  ProviderTypes,
  RetryPolicy,
} from '@mokei/model-provider'

import type { Session } from './session.js'

export type JSONValue =
  | null
  | boolean
  | number
  | string
  | Array<JSONValue>
  | { [key: string]: JSONValue }

export type ToolApprovalStrategy = 'auto' | 'ask' | 'never' | ToolApprovalFn

export type ToolApprovalRequest = ToolApprovalContext & {
  toolCall: FunctionToolCall<unknown>
  signal: AbortSignal
}

export type ToolApprovalFn = (
  request: ToolApprovalRequest,
) => Promise<boolean | ToolApprovalDecision>

export type ToolApprovalContext = {
  iteration: number
  history: Array<AgentEvent>
  tool?: ContextTool
}

export type ToolApprovalDecision = {
  approved: boolean
  reason?: string
  meta?: Record<string, JSONValue>
}

export type ElicitationRequest = HostElicitRequest & {
  toolCall?: FunctionToolCall<unknown>
}

export type ElicitationFn = (request: ElicitationRequest) => ElicitResult | Promise<ElicitResult>

export type AgentRunParams<T extends ProviderTypes = ProviderTypes> = {
  prompt: string
  messages?: Array<Message<T['MessagePart'], T['ToolCall']>>
  signal?: AbortSignal
  conversationID?: string
}

export type AgentParams<T extends ProviderTypes = ProviderTypes> = {
  session: Session<T>
  provider: string | ModelProvider<T>
  model: string
  name?: string
  description?: string
  systemPrompt?: string
  toolApproval?: ToolApprovalStrategy
  maxIterations?: number
  timeout?: number
  toolTimeout?: number
  onEvent?: (event: AgentEvent) => void
  onElicitation?: ElicitationFn
  retry?: RetryPolicy | false
}

export type ResolvedAgentParams<T extends ProviderTypes = ProviderTypes> = {
  session: Session<T>
  provider: ModelProvider<T>
  model: string
  name: string | undefined
  description: string | undefined
  systemPrompt: string | undefined
  toolApproval: ToolApprovalStrategy
  maxIterations: number
  timeout: number
  toolTimeout: number
  onEvent: ((event: AgentEvent) => void) | undefined
  onElicitation?: ElicitationFn
  retry?: RetryPolicy | false
}

export type AgentEvent<T extends ProviderTypes = ProviderTypes> =
  | AgentStartEvent
  | AgentIterationStartEvent
  | AgentTextDeltaEvent
  | AgentTextCompleteEvent
  | AgentReasoningDeltaEvent
  | AgentReasoningCompleteEvent
  | AgentToolCallPendingEvent
  | AgentToolCallApprovedEvent
  | AgentToolCallDeniedEvent
  | AgentToolCallStartEvent
  | AgentToolCallCompleteEvent
  | AgentToolCallErrorEvent
  | AgentElicitationRequestEvent
  | AgentElicitationResponseEvent
  | AgentElicitationErrorEvent
  | AgentElicitationCompleteEvent
  | AgentIterationCompleteEvent
  | AgentCompleteEvent<T>
  | AgentRetryEvent
  | AgentErrorEvent
  | AgentTimeoutEvent
  | AgentMaxIterationsEvent

export type AgentStartEvent = {
  type: 'start'
  prompt: string
  timestamp: number
}

export type AgentIterationStartEvent = {
  type: 'iteration-start'
  iteration: number
  timestamp: number
}

export type AgentTextDeltaEvent = {
  type: 'text-delta'
  text: string
  timestamp: number
}

export type AgentTextCompleteEvent = {
  type: 'text-complete'
  text: string
  timestamp: number
}

export type AgentReasoningDeltaEvent = {
  type: 'reasoning-delta'
  reasoning: string
  timestamp: number
}

export type AgentReasoningCompleteEvent = {
  type: 'reasoning-complete'
  reasoning: string
  timestamp: number
}

export type AgentToolCallPendingEvent = {
  type: 'tool-call-pending'
  toolCall: FunctionToolCall<unknown>
  timestamp: number
}

export type AgentToolCallApprovedEvent = {
  type: 'tool-call-approved'
  toolCall: FunctionToolCall<unknown>
  timestamp: number
}

export type AgentToolCallDeniedEvent = {
  type: 'tool-call-denied'
  toolCall: FunctionToolCall<unknown>
  reason?: string
  timestamp: number
}

export type AgentToolCallStartEvent = {
  type: 'tool-call-start'
  toolCall: FunctionToolCall<unknown>
  timestamp: number
}

export type AgentToolCallCompleteEvent = {
  type: 'tool-call-complete'
  toolCall: FunctionToolCall<unknown>
  result: CallToolResult
  timestamp: number
}

export type AgentToolCallErrorEvent = {
  type: 'tool-call-error'
  toolCall: FunctionToolCall<unknown>
  error: Error
  timestamp: number
}

export type AgentElicitationRequestEvent = {
  type: 'elicitation-request'
  requestID: string
  key: string
  params: HostElicitRequest['params']
  toolCall?: FunctionToolCall<unknown>
  timestamp: number
}

export type AgentElicitationResponseEvent = {
  type: 'elicitation-response'
  requestID: string
  key: string
  action: ElicitResult['action']
  toolCall?: FunctionToolCall<unknown>
  timestamp: number
}

export type AgentElicitationErrorEvent = {
  type: 'elicitation-error'
  requestID: string
  key: string
  error: Error
  toolCall?: FunctionToolCall<unknown>
  timestamp: number
}

export type AgentElicitationCompleteEvent = {
  type: 'elicitation-complete'
  key: string
  elicitationId: string
  timestamp: number
}

export type AgentIterationCompleteEvent = {
  type: 'iteration-complete'
  iteration: number
  hasToolCalls: boolean
  timestamp: number
}

export type AgentCompleteEvent<T extends ProviderTypes = ProviderTypes> = {
  type: 'complete'
  result: AgentResult<T>
  timestamp: number
}

export type AgentRetryEvent = {
  type: 'retry'
  iteration: number
  attempt: number
  maxRetries: number
  error: unknown
  retryInMs: number
  timestamp: number
}

export type AgentErrorEvent = {
  type: 'error'
  error: Error
  timestamp: number
}

export type AgentTimeoutEvent = {
  type: 'timeout'
  timestamp: number
}

export type AgentMaxIterationsEvent = {
  type: 'max-iterations'
  iteration: number
  timestamp: number
}

export type AgentResult<T extends ProviderTypes = ProviderTypes> = {
  text: string
  messages: Array<Message<T['MessagePart'], T['ToolCall']>>
  iterations: number
  toolCalls: Array<AgentToolCallRecord>
  inputTokens: number
  outputTokens: number
  duration: number
  finishReason: AgentFinishReason
}

export type AgentToolCallRecord = {
  call: FunctionToolCall<unknown>
  result?: CallToolResult
  approved: boolean
  denialReason?: string
  error?: Error
}

export type AgentFinishReason = 'complete' | 'max-iterations' | 'timeout' | 'aborted' | 'error'

export const AGENT_DEFAULTS = {
  maxIterations: 10,
  timeout: 5 * 60 * 1000,
  toolTimeout: 2 * 60 * 1000,
  toolApproval: 'auto' as const,
} as const
