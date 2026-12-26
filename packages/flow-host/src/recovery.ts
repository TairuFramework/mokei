import type { TaskStore } from '@mokei/context-server'
import { getMokeiLogger } from '@mokei/logger'

import { isAllowed } from './approval.js'
import type { ChangeRun } from './launch.js'
import { approvalItem, interruptedError } from './run-helpers.js'
import type { RunStore } from './run-store.js'
import type { InboxItem, RunRecord } from './types.js'
import { FLOW_RUN_META, hasUnclaimedUnreadableTask, isUnreadableTask } from './unreadable.js'

export async function recoverRuns(params: {
  withRun<T>(runID: string, work: () => T): T
  store: RunStore
  taskStore: TaskStore
  change: ChangeRun
  resume(record: RunRecord): void
  addApproval(item: InboxItem): void
  allow: Array<string>
  launchAllowed(runID: string): Promise<RunRecord>
  watch(runID: string, taskID: string): Promise<void>
  cancelTask(runID: string, taskID: string): Promise<RunRecord>
  keepUnlinked(runID: string): void
}) {
  const runs = await params.store.list({
    states: ['awaiting_approval', 'working', 'input_required'],
  })
  const logger = getMokeiLogger('flow-host')
  const initial: Array<Promise<void>> = []
  for (let run of runs) {
    params.resume(run)
    await params.withRun(run.runID, async () => {
      try {
        if (run.state === 'awaiting_approval') {
          if (isAllowed(run.plan.tools, params.allow)) {
            const launched = await params.launchAllowed(run.runID)
            if (
              launched.taskID !== undefined &&
              (launched.state === 'working' || launched.state === 'input_required')
            ) {
              initial.push(params.watch(run.runID, launched.taskID))
            }
          } else params.addApproval(approvalItem(run))
          return
        }
        if (run.state === 'working' && run.taskID === undefined) {
          const tasks = await params.taskStore.list({
            status: ['working', 'input_required', 'completed', 'failed', 'cancelled'],
          })
          const task = tasks.find((task) => task.requestMeta?.[FLOW_RUN_META] === run.runID)
          if (task === undefined && (await hasUnclaimedUnreadableTask(params))) {
            if (run.cancelRequested) {
              await params.change(run.runID, () => ({ state: 'cancelled' }))
              return
            }
            params.keepUnlinked(run.runID)
            logger.error('Run {runID} stays as it is: a stored task cannot be read', {
              runID: run.runID,
            })
            return
          }
          run = await params.change(run.runID, () => {
            return task === undefined
              ? { state: 'failed', error: interruptedError() }
              : { taskID: task.taskID }
          })
        }
        if (run.taskID === undefined) return
        if (run.cancelRequested) {
          await params.cancelTask(run.runID, run.taskID)
          return
        }
        if (await isUnreadableTask(params.taskStore, run.taskID)) {
          logger.error('Run {runID} stays as it is: its stored task cannot be read', {
            runID: run.runID,
          })
          return
        }
        initial.push(params.watch(run.runID, run.taskID))
      } catch (error) {
        logger.error('Run recovery failed for {runID}: {error}', { runID: run.runID, error })
        await params.change(run.runID, () => ({ state: 'failed', error: interruptedError(error) }))
      }
    })
  }
  await Promise.all(initial)
}
