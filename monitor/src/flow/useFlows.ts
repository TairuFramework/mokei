import type { FlowSummary } from '@mokei/flow-client'
import { useMemo } from 'react'

import { useFlow } from './FlowProvider.js'
import { type ReconciledQuery, useReconciledQuery } from './useReconciledQuery.js'

const flowQueryAdapters: Pick<
  ReconciledQuery<Array<FlowSummary>, never>,
  'affected' | 'readAffected' | 'merge' | 'apply'
> = {
  affected: () => undefined,
  readAffected: () => Promise.reject(new Error('Flow definitions have no live events')),
  merge: (data) => data,
  apply: (data) => data,
}

export function useFlows() {
  const { control } = useFlow()
  const query = useMemo<ReconciledQuery<Array<FlowSummary>, never>>(() => {
    return {
      initial: [],
      read: () => control.flows.list(),
      ...flowQueryAdapters,
    }
  }, [control])
  const { data, ...state } = useReconciledQuery(query)
  return { flows: data, ...state }
}
