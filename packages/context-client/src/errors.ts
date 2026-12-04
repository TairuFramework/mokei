import type { ProtocolVersion } from '@mokei/context-protocol'

export type UnsupportedProtocolVersionErrorParams = {
  received: string
  expected?: ProtocolVersion
  cause?: unknown
}

export class UnsupportedProtocolVersionError extends Error {
  constructor(params: UnsupportedProtocolVersionErrorParams) {
    super(
      params.expected == null
        ? `Unsupported protocolVersion "${params.received}"`
        : `Server responded with unsupported protocolVersion "${params.received}"; expected "${params.expected}"`,
      { cause: params.cause },
    )
    this.name = 'UnsupportedProtocolVersionError'
  }
}

export class CapabilityNotDeclaredError extends Error {
  constructor(params: CapabilityNotDeclaredErrorParams) {
    super(`Server did not declare the "${params.capability}" capability`, { cause: params.cause })
    this.name = 'CapabilityNotDeclaredError'
  }
}

export type CapabilityNotDeclaredErrorParams = { capability: string; cause?: unknown }

export class MethodNotInRevisionError extends Error {
  constructor(params: MethodNotInRevisionErrorParams) {
    super(
      params.message ??
        `${params.method} does not exist in protocol version ${params.version}${params.hint == null ? '' : `: ${params.hint}`}`,
      { cause: params.cause },
    )
    this.name = 'MethodNotInRevisionError'
  }
}

export type MethodNotInRevisionErrorParams = {
  method: string
  version: ProtocolVersion
  hint?: string
  message?: string
  cause?: unknown
}

export class MRTRNotSupportedError extends Error {
  constructor(params: MRTRNotSupportedErrorParams) {
    super(
      `The "${params.handler}" handler is not supported on protocol version ${params.version}: the revision carries its method neither as a server-initiated request nor as a multi round-trip input request (MRTR, SEP-2322)`,
      { cause: params.cause },
    )
    this.name = 'MRTRNotSupportedError'
  }
}

export type MRTRNotSupportedErrorParams = {
  handler: string
  version: ProtocolVersion
  cause?: unknown
}

export class InputRequiredNotSupportedError extends Error {
  constructor(params: InputRequiredNotSupportedErrorParams) {
    super(`The server returned an "input_required" result: ${params.reason}`, {
      cause: params.cause,
    })
    this.name = 'InputRequiredNotSupportedError'
  }
}

export type InputRequiredNotSupportedErrorParams = { reason: string; cause?: unknown }

export class TaskCancelledError extends Error {
  #taskID: string

  constructor(params: { taskID: string; cause?: unknown }) {
    super(`Task ${params.taskID} was cancelled`, { cause: params.cause })
    this.name = 'TaskCancelledError'
    this.#taskID = params.taskID
  }

  get taskID(): string {
    return this.#taskID
  }
}

export class TaskInterruptedError extends Error {
  #taskID: string

  constructor(params: { taskID: string; cause?: unknown }) {
    super(`Task ${params.taskID} was interrupted by a transport loss`, { cause: params.cause })
    this.name = 'TaskInterruptedError'
    this.#taskID = params.taskID
  }

  get taskID(): string {
    return this.#taskID
  }
}

export class TaskInputUnavailableError extends Error {
  #taskID: string
  #key: string

  constructor(params: { taskID: string; key: string; cause?: unknown }) {
    super(`Input request "${params.key}" for task ${params.taskID} could not be fulfilled`, {
      cause: params.cause,
    })
    this.name = 'TaskInputUnavailableError'
    this.#taskID = params.taskID
    this.#key = params.key
  }

  get taskID(): string {
    return this.#taskID
  }

  get key(): string {
    return this.#key
  }
}

export class TaskInputWithdrawnError extends Error {
  #taskID: string
  #key: string

  constructor(params: { taskID: string; key: string; cause?: unknown }) {
    super(`Input request "${params.key}" for task ${params.taskID} was withdrawn`, {
      cause: params.cause,
    })
    this.name = 'TaskInputWithdrawnError'
    this.#taskID = params.taskID
    this.#key = params.key
  }

  get taskID(): string {
    return this.#taskID
  }

  get key(): string {
    return this.#key
  }
}

export class TaskExpiredError extends Error {
  #taskID: string

  constructor(params: { taskID: string; cause?: unknown }) {
    super(`Task ${params.taskID} expired`, { cause: params.cause })
    this.name = 'TaskExpiredError'
    this.#taskID = params.taskID
  }

  get taskID(): string {
    return this.#taskID
  }
}

export class ListMaxPagesError extends Error {
  #method: string
  #pages: number
  #cursor: string
  #results: Array<unknown>

  constructor(params: ListMaxPagesErrorParams) {
    super(`Listing ${params.method} exceeded the maximum of ${params.pages} pages`, {
      cause: params.cause,
    })
    this.name = 'ListMaxPagesError'
    this.#method = params.method
    this.#pages = params.pages
    this.#cursor = params.cursor
    this.#results = params.results
  }

  get method(): string {
    return this.#method
  }
  get pages(): number {
    return this.#pages
  }
  get cursor(): string {
    return this.#cursor
  }
  get results(): Array<unknown> {
    return this.#results
  }
}

export type ListMaxPagesErrorParams = {
  method: string
  pages: number
  cursor: string
  results: Array<unknown>
  cause?: unknown
}

export type ValidationIssue = {
  message: string
  path?: ReadonlyArray<PropertyKey>
}

export class StructuredContentValidationError extends Error {
  #toolName: string
  #issues: Array<ValidationIssue>

  constructor(params: StructuredContentValidationErrorParams) {
    super(`Invalid structuredContent returned by tool ${params.toolName}`, { cause: params.cause })
    this.name = 'StructuredContentValidationError'
    this.#toolName = params.toolName
    this.#issues = params.issues
  }

  get toolName(): string {
    return this.#toolName
  }
  get issues(): Array<ValidationIssue> {
    return this.#issues
  }
}

export type StructuredContentValidationErrorParams = {
  toolName: string
  issues: Array<ValidationIssue>
  cause?: unknown
}

export type ExtensionNotDeclaredErrorParams = { extension: string; cause?: unknown }

export class ExtensionNotDeclaredError extends Error {
  #extension: string

  constructor(params: ExtensionNotDeclaredErrorParams) {
    super(`Server did not declare the ${params.extension} extension`, { cause: params.cause })
    this.name = 'ExtensionNotDeclaredError'
    this.#extension = params.extension
  }

  get extension(): string {
    return this.#extension
  }
}
