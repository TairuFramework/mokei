export type StoredValueUnreadableErrorParams = {
  place: string
  remedy?: string
  replaceable?: boolean
}

export class StoredValueUnreadableError extends Error {
  #replaceable: boolean

  constructor(params: StoredValueUnreadableErrorParams) {
    const remedy = params.remedy === undefined ? '' : `. ${params.remedy}`
    super(`A stored value cannot be read: ${params.place}${remedy}`)
    this.name = 'StoredValueUnreadableError'
    this.#replaceable = params.replaceable ?? false
  }

  get replaceable(): boolean {
    return this.#replaceable
  }
}
