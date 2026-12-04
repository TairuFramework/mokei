import {
  type BaggageEntry,
  type Context,
  extractW3CTraceContext,
  parseBaggage,
  withActiveBaggage,
  withActiveContext,
} from '@sozai/otel'

export function activeContextFromMeta(
  meta: Record<string, unknown> | undefined,
): Context | undefined {
  return meta == null ? undefined : extractW3CTraceContext(meta)
}

export function baggageEntriesFromMeta(
  meta: Record<string, unknown> | undefined,
): Array<BaggageEntry> {
  const baggage = meta?.baggage
  return typeof baggage === 'string' ? parseBaggage(baggage) : []
}

export function withRequestMeta<T>(meta: Record<string, unknown> | undefined, fn: () => T): T {
  const ctx = activeContextFromMeta(meta)
  const entries = baggageEntriesFromMeta(meta)
  const run = entries.length === 0 ? fn : () => withActiveBaggage(entries, fn)
  return ctx == null ? run() : withActiveContext(ctx, run)
}
