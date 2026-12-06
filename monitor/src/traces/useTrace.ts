import type { HostEvent } from '@mokei/host-protocol'
import { useCallback, useEffect, useReducer, useRef } from 'react'

import { useHostConnection } from '../host/useHostConnection.js'
import {
  applyCall,
  applyLog,
  applySnapshot,
  applySpan,
  emptyTraceState,
  mergeSummaries,
  type TraceState,
  toCall,
} from './trace-merge.js'

const OLDER_LOGS_PAGE = 500

type TraceEvent = Extract<HostEvent, { type: 'span:start' | 'span:end' | 'log' | 'trace:summary' }>

function applyEvent(state: TraceState, event: TraceEvent, traceID: string): TraceState {
  if (event.data.traceID !== traceID) {
    if (event.type !== 'span:start' && event.type !== 'span:end') return state
    const call = toCall(event.data, traceID)
    return call == null ? state : applyCall(state, call)
  }
  switch (event.type) {
    case 'span:start':
    case 'span:end':
      return applySpan(state, event.data)
    case 'log':
      return applyLog(state, event.data)
    case 'trace:summary': {
      const summaries =
        state.summary == null ? new Map() : new Map([[state.summary.traceID, state.summary]])
      return { ...state, summary: mergeSummaries(summaries, [event.data]).get(event.data.traceID) }
    }
  }
}

function noop() {}

export type TraceQueryOutcome =
  | { status: 'available' | 'missing'; error?: never }
  | { status: 'error'; error: Error; notFound: boolean }

export type TraceQueryState = {
  data: TraceState | undefined
  phase: 'idle' | 'loading' | 'ready'
  outcome: TraceQueryOutcome
  logs: 'idle' | 'loading'
}

export type TraceQueryAction =
  | { type: 'reset'; loading: boolean }
  | { type: 'read' }
  | { type: 'publish'; data: TraceState; found?: boolean }
  | { type: 'missing' }
  | { type: 'failed'; error: Error }
  | { type: 'finished' }
  | { type: 'logs'; status: 'idle' | 'loading' }

const initialTraceQuery: TraceQueryState = {
  data: undefined,
  phase: 'idle',
  outcome: { status: 'available' },
  logs: 'idle',
}

function traceQueryReducer(state: TraceQueryState, action: TraceQueryAction): TraceQueryState {
  switch (action.type) {
    case 'reset':
      return { ...initialTraceQuery, phase: action.loading ? 'loading' : 'idle' }
    case 'read':
      return { ...state, phase: 'loading', outcome: { status: 'available' } }
    case 'publish':
      return {
        ...state,
        data: action.data,
        outcome: !action.found
          ? state.outcome
          : state.outcome.status === 'error'
            ? { ...state.outcome, notFound: false }
            : { status: 'available' },
      }
    case 'missing':
      return {
        ...state,
        outcome:
          state.outcome.status === 'error'
            ? { ...state.outcome, notFound: true }
            : { status: 'missing' },
      }
    case 'failed':
      return {
        ...state,
        outcome: {
          status: 'error',
          error: action.error,
          notFound:
            state.outcome.status === 'missing' ||
            (state.outcome.status === 'error' && state.outcome.notFound),
        },
      }
    case 'finished':
      return { ...state, phase: 'ready' }
    case 'logs':
      return { ...state, logs: action.status }
  }
}

export function useTrace(traceID: string | undefined): {
  state: TraceState | undefined
  loading: boolean
  notFound: boolean
  error: Error | undefined
  retry(): void
  loadOlderLogs(): void
  loadingLogs: boolean
} {
  const { client, epoch, connected, subscribe } = useHostConnection()
  const [query, dispatch] = useReducer(traceQueryReducer, initialTraceQuery)
  const state = query.data
  const loading = query.phase === 'loading'
  const notFound =
    query.outcome.status === 'missing' ||
    (query.outcome.status === 'error' && query.outcome.notFound)
  const error = query.outcome.error
  const loadingLogs = query.logs === 'loading'
  const retryRead = useRef(noop)
  const retry = useCallback(() => retryRead.current(), [])
  const loadOlder = useRef(noop)
  const loadOlderLogs = useCallback(() => loadOlder.current(), [])

  useEffect(() => {
    let stopped = false
    let pending = false
    let current: TraceState = emptyTraceState()
    let logCursor: string | undefined
    let loadingOlder = false
    const buffered: Array<TraceEvent> = []
    dispatch({ type: 'reset', loading: connected && traceID != null })
    if (!connected || traceID == null) return
    const off = subscribe(
      ['span:start', 'span:end', 'log', 'trace:summary'],
      (event, eventEpoch) => {
        if (stopped || eventEpoch !== epoch) return
        const next = applyEvent(current, event, traceID)
        if (next === current && event.data.traceID !== traceID) return
        if (pending) buffered.push(event)
        else {
          current = next
          dispatch({ type: 'publish', data: current, found: true })
        }
      },
    )
    const selectedTraceID = traceID
    async function read() {
      if (stopped || pending) return
      pending = true
      dispatch({ type: 'read' })
      try {
        const result = await client.request('traces.get', { param: { traceID: selectedTraceID } })
        if (stopped) return
        current = applySnapshot(current, result)
        for (const event of buffered) current = applyEvent(current, event, selectedTraceID)
        dispatch({ type: 'publish', data: current })
      } catch (error: unknown) {
        if (stopped) return
        const missing =
          typeof error === 'object' &&
          error != null &&
          'code' in error &&
          error.code === 'TRACE_NOT_FOUND'
        if (missing) dispatch({ type: 'missing' })
        else
          dispatch({
            type: 'failed',
            error: error instanceof Error ? error : new Error(String(error)),
          })
        if (buffered.length > 0) {
          for (const event of buffered) current = applyEvent(current, event, selectedTraceID)
          dispatch({ type: 'publish', data: current, found: true })
        }
      } finally {
        if (!stopped) {
          pending = false
          buffered.length = 0
          dispatch({ type: 'finished' })
        }
      }
    }
    async function readOlderLogs() {
      if (stopped || loadingOlder) return
      loadingOlder = true
      dispatch({ type: 'logs', status: 'loading' })
      try {
        const oldest = Math.min(...[...current.logs.values()].map((log) => log.timestamp))
        const result = await client.request('traces.logs', {
          param: {
            traceID: selectedTraceID,
            limit: OLDER_LOGS_PAGE,
            ...(logCursor == null
              ? Number.isFinite(oldest)
                ? { before: oldest }
                : {}
              : { cursor: logCursor }),
          },
        })
        if (stopped) return
        for (const log of result.logs) current = applyLog(current, log)
        logCursor = result.cursor
        current = { ...current, logsTruncated: result.cursor != null }
        dispatch({ type: 'publish', data: current })
      } catch (error: unknown) {
        if (!stopped)
          dispatch({
            type: 'failed',
            error: error instanceof Error ? error : new Error(String(error)),
          })
      } finally {
        loadingOlder = false
        if (!stopped) dispatch({ type: 'logs', status: 'idle' })
      }
    }
    retryRead.current = () => void read()
    loadOlder.current = () => void readOlderLogs()
    void read()
    return () => {
      stopped = true
      off()
      retryRead.current = noop
      loadOlder.current = noop
    }
  }, [client, epoch, connected, subscribe, traceID])

  return { state, loading, notFound, error, retry, loadOlderLogs, loadingLogs }
}
