export type StoredValueUnreadableErrorParams = { place: string }

export class StoredValueUnreadableError extends Error {
  constructor(params: StoredValueUnreadableErrorParams) {
    super(`A stored value cannot be read: ${params.place}`)
    this.name = 'StoredValueUnreadableError'
  }
}
