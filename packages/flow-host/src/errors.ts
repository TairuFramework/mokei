import { HostErrors } from '@mokei/host-protocol'
import { CodedError } from '@sozai/error'

export type FlowNotFoundErrorParams = { flowID: string }

export class FlowNotFoundError extends CodedError {
  constructor(params: FlowNotFoundErrorParams) {
    super(HostErrors.params('FLOW_NOT_FOUND', { message: `Flow not found: ${params.flowID}` }))
    this.name = 'FlowNotFoundError'
  }
}

export type FlowCheckErrorParams = { issues: Array<string> }

export class FlowCheckError extends CodedError {
  #issues: Array<string>

  constructor(params: FlowCheckErrorParams) {
    super(
      HostErrors.params('FLOW_INVALID', {
        message: params.issues.join('; '),
        data: { issues: [...params.issues] },
      }),
    )
    this.name = 'FlowCheckError'
    this.#issues = params.issues
  }

  get issues(): Array<string> {
    return this.#issues
  }
}

export type RunNotFoundErrorParams = { runID: string }

export class RunNotFoundError extends CodedError {
  constructor(params: RunNotFoundErrorParams) {
    super(HostErrors.params('RUN_NOT_FOUND', { message: `Run not found: ${params.runID}` }))
    this.name = 'RunNotFoundError'
  }
}

export type InboxItemNotFoundErrorParams = { itemID: string }

export class InboxItemNotFoundError extends CodedError {
  constructor(params: InboxItemNotFoundErrorParams) {
    super(
      HostErrors.params('INBOX_ITEM_NOT_FOUND', {
        message: `Inbox item not found: ${params.itemID}`,
      }),
    )
    this.name = 'InboxItemNotFoundError'
  }
}

export type InboxAnswerInvalidErrorParams = { issues: Array<string> }

export class InboxAnswerInvalidError extends CodedError {
  #issues: Array<string>

  constructor(params: InboxAnswerInvalidErrorParams) {
    super(
      HostErrors.params('INBOX_ANSWER_INVALID', {
        message: params.issues.join('; '),
        data: { issues: [...params.issues] },
      }),
    )
    this.name = 'InboxAnswerInvalidError'
    this.#issues = params.issues
  }

  get issues(): Array<string> {
    return this.#issues
  }
}
