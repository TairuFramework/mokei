import type { FlowEvent } from '@mokei/flow-client'
import { useCallback, useEffect, useReducer, useRef } from 'react'

import { useFlow } from './FlowProvider.js'
import { createGenerationGuard } from './reconcile.js'

export type ReconciledQuery<Data, Entry> = {
  initial: Data
  read(): Promise<Data>
  affected(event: FlowEvent): string | undefined
  readAffected(id: string): Promise<Entry>
  refreshOn?(event: FlowEvent): boolean
  refreshAfterAffected?(entry: Entry): boolean
  merge(data: Data, id: string, entry: Entry): Data
  apply(data: Data, event: FlowEvent): Data
  observe?(event: FlowEvent): void
}

export type QueryResult = { result: 'success'; error?: never } | { result: 'error'; error: unknown }

export type ReconciledQueryState<Data> = QueryResult & {
  data: Data
  status: 'loading' | 'ready'
  revision: number
}

export type ReconciledQueryAction<Data> =
  | { type: 'refresh' }
  | { type: 'reset'; initial: Data; refreshing: boolean; ready: boolean }
  | { type: 'snapshot'; data: Data }
  | { type: 'update'; update(data: Data): Data }
  | { type: 'failed'; error: unknown }
  | { type: 'finished' }

function queryReducer<Data>(
  state: ReconciledQueryState<Data>,
  action: ReconciledQueryAction<Data>,
): ReconciledQueryState<Data> {
  switch (action.type) {
    case 'refresh':
      return { ...state, revision: state.revision + 1 }
    case 'reset':
      return {
        data: action.refreshing ? state.data : action.initial,
        status: action.ready ? 'loading' : 'ready',
        result: 'success',
        revision: state.revision,
      }
    case 'snapshot':
      return { data: action.data, status: 'loading', result: 'success', revision: state.revision }
    case 'update':
      return { ...state, data: action.update(state.data) }
    case 'failed':
      return { ...state, result: 'error', error: action.error }
    case 'finished':
      return { ...state, status: 'ready' }
  }
}

export function useReconciledQuery<Data, Entry>(query: ReconciledQuery<Data, Entry>) {
  const { connected, epoch, on, status } = useFlow()
  const ready = connected && status?.state === 'ready'
  const guard = useRef(createGenerationGuard())
  const [state, dispatch] = useReducer(queryReducer<Data>, {
    data: query.initial,
    status: ready ? 'loading' : 'ready',
    result: 'success',
    revision: 0,
  })
  const { revision } = state
  const refresh = useCallback(() => dispatch({ type: 'refresh' }), [])
  const source = useRef<{ epoch: number; query: ReconciledQuery<Data, Entry>; ready: boolean }>(
    undefined,
  )

  useEffect(() => {
    const generation = guard.current.next()
    const current = () => guard.current.isCurrent(generation)
    const previous = source.current
    const refreshing =
      previous?.epoch === epoch && previous.query === query && previous.ready === ready
    source.current = { epoch, query, ready }
    dispatch({ type: 'reset', initial: query.initial, refreshing, ready })
    if (!ready) return
    let buffering = true
    let refreshAfterBuffer = false
    const buffered = new Set<string>()
    const versions = new Map<string, number>()
    const off = on((event) => {
      query.observe?.(event)
      if (query.refreshOn?.(event)) {
        if (buffering) refreshAfterBuffer = true
        else refresh()
      }
      const id = query.affected(event)
      if (id == null) return
      versions.set(id, (versions.get(id) ?? 0) + 1)
      if (buffering) buffered.add(id)
      else dispatch({ type: 'update', update: (data) => query.apply(data, event) })
    })
    void (async () => {
      try {
        const snapshot = await query.read()
        if (!current()) return
        dispatch({ type: 'snapshot', data: snapshot })
      } catch (error) {
        if (!current()) return
        dispatch({ type: 'failed', error })
      }
      buffering = false
      await Promise.all(
        [...buffered].map(async (id) => {
          const version = versions.get(id)
          try {
            const entry = await query.readAffected(id)
            if (current() && versions.get(id) === version) {
              dispatch({ type: 'update', update: (data) => query.merge(data, id, entry) })
              if (query.refreshAfterAffected?.(entry)) refreshAfterBuffer = true
            }
          } catch (error) {
            if (current() && versions.get(id) === version) dispatch({ type: 'failed', error })
          }
        }),
      )
      if (refreshAfterBuffer && current()) refresh()
      if (current()) dispatch({ type: 'finished' })
    })()
    return () => {
      off()
      guard.current.next()
    }
  }, [epoch, on, query, ready, revision])

  return { data: state.data, loading: state.status === 'loading', error: state.error, refresh }
}
