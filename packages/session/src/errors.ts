import { CodedError } from '@sozai/error'

import { SessionErrors } from './error-registry.js'

export class ToolCallTimeoutError extends CodedError {
  #toolName: string
  #timeoutMs: number

  constructor(params: ToolCallTimeoutErrorParams) {
    super(
      SessionErrors.params('TOOL_CALL_TIMEOUT', {
        ...params,
        message: `tool "${params.toolName}" timed out after ${params.timeoutMs}ms`,
      }),
    )
    this.name = 'ToolCallTimeoutError'
    this.#toolName = params.toolName
    this.#timeoutMs = params.timeoutMs
  }

  get toolName(): string {
    return this.#toolName
  }

  get timeoutMs(): number {
    return this.#timeoutMs
  }
}
export type ToolCallTimeoutErrorParams = { toolName: string; timeoutMs: number; cause?: unknown }

export class ToolCallCancelledError extends CodedError {
  #toolName: string

  constructor(params: ToolCallCancelledErrorParams) {
    super(
      SessionErrors.params('TOOL_CALL_CANCELLED', {
        ...params,
        message: `tool "${params.toolName}" cancelled by user`,
      }),
    )
    this.name = 'ToolCallCancelledError'
    this.#toolName = params.toolName
  }

  get toolName(): string {
    return this.#toolName
  }
}
export type ToolCallCancelledErrorParams = { toolName: string; cause?: unknown }

export class UnknownToolError extends Error {
  #toolName: string
  #availableTools: Array<string>

  constructor(params: UnknownToolErrorParams) {
    const list =
      params.availableTools.length > 0 ? params.availableTools.join(', ') : '(none available)'
    super(`unknown tool "${params.toolName}". Available tools: ${list}`, { cause: params.cause })
    this.name = 'UnknownToolError'
    this.#toolName = params.toolName
    this.#availableTools = params.availableTools
  }

  get toolName(): string {
    return this.#toolName
  }

  get availableTools(): Array<string> {
    return this.#availableTools
  }
}
export type UnknownToolErrorParams = {
  toolName: string
  availableTools: Array<string>
  cause?: unknown
}
