import { createValidatorCache, type Schema, type Validator } from '@sozai/schema'

export const MAX_COMPILES = 256
export const MAX_ENTRIES = 64

const cache = createValidatorCache({ maxCompiles: MAX_COMPILES, maxEntries: MAX_ENTRIES })

export function validatorFor(schema: Schema): Validator<unknown> {
  return cache.get<Schema, unknown>(schema)
}

export function validatorCacheStats(): { generation: number; compiles: number; entries: number } {
  return cache.stats()
}

export function resetValidatorCache(): void {
  cache.clear()
}
