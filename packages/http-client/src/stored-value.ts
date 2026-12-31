import { CodedError } from '@sozai/error'

import { StoreErrors } from './error-registry.js'

export type StoredValueUnreadableErrorParams = {
  place: string
  remedy?: string
  replaceable?: boolean
}

export class StoredValueUnreadableError extends CodedError {
  #replaceable: boolean

  constructor(params: StoredValueUnreadableErrorParams) {
    const remedy = params.remedy === undefined ? '' : `. ${params.remedy}`
    super(
      StoreErrors.params('STORED_VALUE_UNREADABLE', {
        message: `A stored value cannot be read: ${params.place}${remedy}`,
      }),
    )
    this.name = 'StoredValueUnreadableError'
    this.#replaceable = params.replaceable ?? false
  }

  get replaceable(): boolean {
    return this.#replaceable
  }
}
