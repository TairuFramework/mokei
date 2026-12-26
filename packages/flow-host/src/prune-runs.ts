import type { TaskStore } from '@mokei/context-server'
import { isTerminalRunState, TERMINAL_RUN_STATES } from '@mokei/flow-client'
import { getReporter } from '@sozai/log'

import type { RunStore } from './run-store.js'
import type { TraceStore } from './trace-store.js'
import { findUnlinkedTasks, type UnlinkedTasks } from './unreadable.js'

async function listRunTraceIDs(runStore: RunStore): Promise<Array<string>> {
  if (runStore.listTraceIDs !== undefined) return runStore.listTraceIDs()
  const runs = await runStore.list({})
  return runs.flatMap((run) => (run.traceID === undefined ? [] : [run.traceID]))
}

export async function pruneRuns(params: {
  runStore: RunStore
  taskStore: TaskStore
  traceStore: TraceStore
  before: number
}): Promise<{ runs: number; skipped: number; spans: number; logs: number }> {
  const { runStore, taskStore, traceStore, before } = params
  const report = getReporter(['mokei', 'flow-host', 'capture'], '@mokei/flow-host')
  const counts = { runs: 0, skipped: 0, spans: 0, logs: 0 }
  const activeTraceIDs = new Set(await traceStore.listActiveTraceIDs())
  const candidates = await runStore.list({
    states: [...TERMINAL_RUN_STATES],
    updatedBefore: before,
  })

  let unlinkedTasks: Promise<UnlinkedTasks> | undefined
  for (const candidate of candidates) {
    try {
      const run = await runStore.get(candidate.runID)
      if (run === undefined || !isTerminalRunState(run.state) || !(run.updatedAt < before)) {
        counts.skipped++
        continue
      }
      if (run.traceID !== undefined && activeTraceIDs.has(run.traceID)) {
        counts.skipped++
        continue
      }
      if (run.taskID !== undefined) {
        const task = await taskStore.get(run.taskID)
        if (
          task !== undefined &&
          task.status !== 'completed' &&
          task.status !== 'failed' &&
          task.status !== 'cancelled'
        ) {
          counts.skipped++
          report(`Skipped pruning run ${run.runID}: task ${run.taskID} remains ${task.status}`)
          continue
        }
      }
      if (run.taskID === undefined && run.state !== 'denied') {
        unlinkedTasks ??= findUnlinkedTasks({ store: runStore, taskStore })
        const { active, hasUnreadable } = await unlinkedTasks
        const task = active.get(run.runID)
        if (task !== undefined || hasUnreadable) {
          counts.skipped++
          report(
            task === undefined
              ? `Skipped pruning run ${run.runID}: a stored task cannot be read`
              : `Skipped pruning run ${run.runID}: task ${task.taskID} remains ${task.status}`,
          )
          continue
        }
      }
      if (run.traceID !== undefined) {
        const deleted = await traceStore.deleteTraces([run.traceID])
        counts.spans += deleted.spans
        counts.logs += deleted.logs
      }
      if (run.taskID !== undefined) await taskStore.delete(run.taskID)
      await runStore.delete(run.runID)
      counts.runs++
    } catch (error) {
      report(`Failed to prune run ${candidate.runID}`, error)
    }
  }

  const keepTraceIDs = [
    ...(await listRunTraceIDs(runStore)),
    ...(await traceStore.listActiveTraceIDs()),
  ]
  const swept = await traceStore.deleteBefore(before, keepTraceIDs)
  counts.spans += swept.spans
  counts.logs += swept.logs
  return counts
}
