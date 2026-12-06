import type { TraceSummary } from '@mokei/host-protocol'
import { useCallback, useEffect, useReducer, useRef } from 'react'

import { useHostConnection } from '../host/useHostConnection.js'
import { mergeSummaries } from './trace-merge.js'
import { traceSearchText } from './trace-summary.js'

function noop() {}

export const MAX_LIVE_TRACES = 1000

export function pruneSummaries(
  current: Map<string, TraceSummary>,
  cap: number,
): { summaries: Map<string, TraceSummary>; pruned: boolean } {
  if (current.size <= cap) return { summaries: current, pruned: false }
  const next = new Map(current)
  const inactive = [...current.values()]
    .filter((summary) => !summary.active)
    .sort((a, b) => a.startTime - b.startTime)
  for (const summary of inactive) {
    if (next.size <= cap) break
    next.delete(summary.traceID)
  }
  return { summaries: next, pruned: next.size < current.size }
}

export type TraceListFilters = {
  kind?: TraceSummary['kind']
  active?: boolean
  outcome?: TraceSummary['outcome']
  name?: string
  since?: number
  until?: number
}

export type TraceListOutcome =
  | { status: 'idle' | 'loading' | 'ready'; error?: never }
  | { status: 'error'; error: Error }

export type TraceListState = {
  summaries: Map<string, TraceSummary>
  hasMore: boolean
  outcome: TraceListOutcome
}

export type TraceListAction =
  | { type: 'reset' }
  | { type: 'read' }
  | { type: 'publish'; summaries: Map<string, TraceSummary> }
  | { type: 'pagination'; hasMore: boolean }
  | { type: 'failed'; error: Error }
  | { type: 'finished' }

function traceListReducer(state: TraceListState, action: TraceListAction): TraceListState {
  switch (action.type) {
    case 'reset':
      return { summaries: new Map(), hasMore: false, outcome: { status: 'idle' } }
    case 'read':
      return { ...state, outcome: { status: 'loading' } }
    case 'publish':
      return { ...state, summaries: action.summaries }
    case 'pagination':
      return { ...state, hasMore: action.hasMore }
    case 'failed':
      return { ...state, outcome: { status: 'error', error: action.error } }
    case 'finished':
      return state.outcome.status === 'loading' ? { ...state, outcome: { status: 'ready' } } : state
  }
}

export function useTraceList(filters: TraceListFilters): {
  traces: Array<TraceSummary>
  loadMore(): void
  hasMore: boolean
  loading: boolean
  error: Error | undefined
  retry(): void
} {
  const { client, epoch, connected, subscribe } = useHostConnection()
  const { kind, active, outcome, name, since, until } = filters
  const [{ summaries, hasMore, outcome: query }, dispatch] = useReducer(traceListReducer, {
    summaries: new Map(),
    hasMore: false,
    outcome: { status: 'idle' },
  })
  const loading = query.status === 'loading'
  const error = query.error
  const fetchMore = useRef(noop)
  const retryRead = useRef(noop)
  const loadMore = useCallback(() => fetchMore.current(), [])
  const retry = useCallback(() => retryRead.current(), [])

  useEffect(() => {
    let stopped = false
    let pending = false
    let failed = false
    let cursor: string | undefined
    let resumeUntil: number | undefined
    let loaded = 0
    let current = new Map<string, TraceSummary>()
    let buffered: Array<TraceSummary> = []
    const queryFilters = { kind, active, outcome, name, since, until }
    dispatch({ type: 'reset' })
    if (!connected) return

    function publish(incoming: Array<TraceSummary>, live = false) {
      current = mergeSummaries(current, incoming)
      if (live) {
        const result = pruneSummaries(current, Math.max(MAX_LIVE_TRACES, loaded))
        if (result.pruned) {
          current = result.summaries
          const oldest = Math.min(...[...current.values()].map((summary) => summary.startTime))
          resumeUntil = Number.isFinite(oldest) ? oldest : undefined
          cursor = undefined
          dispatch({ type: 'pagination', hasMore: true })
        }
      }
      dispatch({ type: 'publish', summaries: current })
    }
    const off = subscribe(['trace:summary'], (event, eventEpoch) => {
      if (stopped || eventEpoch !== epoch) return
      if (pending) buffered.push(event.data)
      else publish([event.data], true)
    })
    async function read() {
      if (stopped || pending) return
      pending = true
      dispatch({ type: 'read' })
      try {
        const resume =
          cursor == null && resumeUntil != null
            ? { until: Math.min(resumeUntil, queryFilters.until ?? resumeUntil) }
            : {}
        const result = await client.request('traces.list', {
          param: { ...queryFilters, ...resume, limit: 50, ...(cursor == null ? {} : { cursor }) },
        })
        if (stopped) return
        cursor = result.cursor
        resumeUntil = undefined
        loaded = Math.max(loaded, current.size) + result.traces.length
        dispatch({ type: 'pagination', hasMore: cursor != null })
        failed = false
        publish([...result.traces, ...buffered])
      } catch (error: unknown) {
        if (!stopped) {
          failed = true
          dispatch({
            type: 'failed',
            error: error instanceof Error ? error : new Error(String(error)),
          })
          publish(buffered)
        }
      } finally {
        if (!stopped) {
          buffered = []
          pending = false
          dispatch({ type: 'finished' })
        }
      }
    }
    fetchMore.current = () => {
      if (cursor != null || resumeUntil != null) void read()
    }
    retryRead.current = () => {
      if (failed) void read()
    }
    void read()
    return () => {
      stopped = true
      off()
      fetchMore.current = noop
      retryRead.current = noop
    }
  }, [client, epoch, connected, subscribe, kind, active, outcome, name, since, until])

  const traces = [...summaries.values()]
    .filter((summary) => {
      return (
        (kind == null || summary.kind === kind) &&
        (active == null || summary.active === active) &&
        (outcome === undefined || summary.outcome === outcome) &&
        (name == null || traceSearchText(summary).includes(name.toLowerCase())) &&
        (since == null || summary.startTime >= since) &&
        (until == null || summary.startTime <= until)
      )
    })
    .sort((a, b) => Number(b.active) - Number(a.active) || b.startTime - a.startTime)
  return { traces, loadMore, hasMore, loading, error, retry }
}
