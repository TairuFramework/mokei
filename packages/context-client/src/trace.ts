import {
  type BaggageEntry,
  formatBaggage,
  formatTraceparent,
  getActiveBaggage,
  getActiveSpan,
  getActiveTraceContext,
  type TraceContext,
} from '@sozai/otel'

export type TraceMeta = {
  traceparent?: string
  tracestate?: string
  baggage?: string
}

export type BaggageMeta = {
  baggage?: string
}

export function traceMetaFromContext(
  context: TraceContext | undefined,
  tracestate?: string,
): TraceMeta {
  if (context == null) {
    return {}
  }
  const meta: TraceMeta = {
    traceparent: formatTraceparent(context.traceID, context.spanID, context.traceFlags),
  }
  if (tracestate != null && tracestate !== '') {
    meta.tracestate = tracestate
  }
  return meta
}

export function baggageMetaFromEntries(entries: Array<BaggageEntry> | undefined): BaggageMeta {
  if (entries == null || entries.length === 0) {
    return {}
  }
  const baggage = formatBaggage(entries)
  return baggage === '' ? {} : { baggage }
}

export function currentTraceMeta(): TraceMeta {
  const tracestate = getActiveSpan()?.spanContext().traceState?.serialize()
  return {
    ...traceMetaFromContext(getActiveTraceContext(), tracestate),
    ...baggageMetaFromEntries(getActiveBaggage()),
  }
}
