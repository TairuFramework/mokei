import { isTerminalRunState } from '@mokei/flow-client'
import { createKeyedQueue } from '@sozai/async'

import { RunNotFoundError } from './errors.js'
import type { RunStore } from './run-store.js'
import { RunStoreConflictError } from './run-store.js'
import type { RunRecord } from './types.js'

export type TransitionParams = {
  store: RunStore
  runID: string
  compute: (record: RunRecord) => Partial<RunRecord> | undefined
  now?: () => number
}

export async function transition({
  store,
  runID,
  compute,
  now,
}: TransitionParams): Promise<{ record: RunRecord; changed: boolean; stateChanged: boolean }> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const current = await store.get(runID)
    if (current == null) throw new RunNotFoundError({ runID })
    if (isTerminalRunState(current.state))
      return { record: current, changed: false, stateChanged: false }
    const patch = compute(current)
    if (patch == null) return { record: current, changed: false, stateChanged: false }
    try {
      const record = await store.update(
        runID,
        { ...patch, updatedAt: (now ?? Date.now)() },
        { revision: current.revision },
      )
      return { record, changed: true, stateChanged: record.state !== current.state }
    } catch (error) {
      if (!(error instanceof RunStoreConflictError) || attempt === 4) throw error
    }
  }
  throw new Error('Unreachable transition retry state')
}

export type RunQueue = { run<T>(runID: string, work: () => Promise<T>): Promise<T> }

export function createRunQueue(): RunQueue {
  return createKeyedQueue<string>()
}
