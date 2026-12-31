import type { CacheHints } from './server.js'

export const CACHEABLE_METHODS: ReadonlySet<string> = new Set([
  'server/discover',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
])

export const DEFAULT_CACHE_HINTS: Required<CacheHints> = { ttlMs: 0, cacheScope: 'private' }

export type ApplyCacheHintsParams = {
  method: string
  result: Record<string, unknown>
  hints: CacheHints | undefined
  extraMethods?: ReadonlySet<string>
}

export function applyCacheHints({
  method,
  result,
  hints,
  extraMethods,
}: ApplyCacheHintsParams): Record<string, unknown> {
  if (!CACHEABLE_METHODS.has(method) && extraMethods?.has(method) !== true) {
    return result
  }
  return {
    ttlMs: hints?.ttlMs ?? DEFAULT_CACHE_HINTS.ttlMs,
    cacheScope: hints?.cacheScope ?? DEFAULT_CACHE_HINTS.cacheScope,
    ...result,
  }
}
