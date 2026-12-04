export type KeyValueStore<V> = {
  get(key: string): Promise<V | undefined>
  set(key: string, value: V): Promise<void>
  delete(key: string): Promise<void>
  keys(): Promise<Array<string>>
  update(
    key: string,
    fn: (current: V | undefined) => V | undefined | Promise<V | undefined>,
  ): Promise<V | undefined>
}

export function createMemoryStore<V>(): KeyValueStore<V> {
  const map = new Map<string, V>()
  const tails = new Map<string, Promise<unknown>>()

  function serialise<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve()
    const result = previous.then(run, run)
    const tail = result.then(
      () => {},
      () => {},
    )
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return result
  }

  return {
    async get(key) {
      return map.get(key)
    },
    set(key, value) {
      return serialise(key, async () => {
        map.set(key, value)
      })
    },
    delete(key) {
      return serialise(key, async () => {
        map.delete(key)
      })
    },
    async keys() {
      return [...map.keys()]
    },
    update(key, fn) {
      return serialise(key, async () => {
        const current = map.get(key)
        const next = await fn(current)
        if (next === current) return current
        if (next === undefined) map.delete(key)
        else map.set(key, next)
        return next
      })
    },
  }
}
