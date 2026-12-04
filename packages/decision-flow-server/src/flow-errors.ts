import type { FlowIssue } from '@sozai/flow-graph'

export type RegisteredFlowErrorParams = {
  flowID: string
  issues: ReadonlyArray<FlowIssue>
  message: string
}

export class RegisteredFlowError extends Error {
  #flowID: string
  #issues: ReadonlyArray<FlowIssue>

  constructor(params: RegisteredFlowErrorParams) {
    super(params.message)
    this.name = 'RegisteredFlowError'
    this.#flowID = params.flowID
    this.#issues = structuredClone(params.issues)
  }

  get flowID(): string {
    return this.#flowID
  }

  get issues(): Array<FlowIssue> {
    return structuredClone([...this.#issues])
  }
}
