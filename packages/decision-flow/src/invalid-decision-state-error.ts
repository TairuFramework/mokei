export class InvalidDecisionStateError extends Error {
  #code = 'invalid_state'

  constructor() {
    super('Decision state must be a string, object, or array.')
    this.name = 'InvalidDecisionStateError'
  }

  get code(): string {
    return this.#code
  }
}
