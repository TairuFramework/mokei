import { CodedError } from '@sozai/error'

import { DecisionErrors } from './error-registry.js'

export class InvalidDecisionStateError extends CodedError {
  constructor() {
    super(
      DecisionErrors.params('INVALID_DECISION_STATE', {
        message: 'Decision state must be a string, object, or array.',
      }),
    )
    this.name = 'InvalidDecisionStateError'
  }
}
