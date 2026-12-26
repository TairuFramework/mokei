import type { ContextClient } from '@mokei/context-client'
import { type TaskRecord, TaskRecordUnreadableError, type TaskStore } from '@mokei/context-server'
import { isTerminalRunState } from '@mokei/flow-client'

import { isTaskNotFound } from './run-helpers.js'
import { RunRecordUnreadableError, type RunStore } from './run-store.js'
import type { FlowRunSnapshot } from './types.js'

export const FLOW_RUN_META = 'dev.mokei/flow-run'

export async function isUnreadableTask(taskStore: TaskStore, taskID: string): Promise<boolean> {
  try {
    await taskStore.get(taskID)
    return false
  } catch (error) {
    return error instanceof TaskRecordUnreadableError
  }
}

export type TaskHold = 'unreadable' | 'cancelling' | 'finished'

export async function findTaskHold(store: RunStore, runID: string): Promise<TaskHold | undefined> {
  try {
    const run = await store.get(runID)
    if (run === undefined) return undefined
    if (isTerminalRunState(run.state)) return 'finished'
    return run.cancelRequested ? 'cancelling' : undefined
  } catch (error) {
    if (error instanceof RunRecordUnreadableError) return 'unreadable'
    throw error
  }
}

export async function hasUnclaimedUnreadableTask(params: {
  store: RunStore
  taskStore: TaskStore
}): Promise<boolean> {
  const unreadable = (await params.taskStore.listUnreadableIDs?.()) ?? []
  if (unreadable.length === 0) return false
  const claimed = new Set((await params.store.list({})).map((run) => run.taskID))
  return unreadable.some((taskID) => !claimed.has(taskID))
}

async function findActiveTask(
  taskStore: TaskStore,
  runID: string,
): Promise<TaskRecord | undefined> {
  const tasks = await taskStore.list({ status: ['working', 'input_required'] })
  return tasks.find((task) => task.requestMeta?.[FLOW_RUN_META] === runID)
}

export async function cancelUnreadableRun(params: {
  client: ContextClient
  store: RunStore
  taskStore: TaskStore
  runID: string
  error: RunRecordUnreadableError
}): Promise<FlowRunSnapshot> {
  const { client, store, taskStore, runID, error } = params
  const index = await store.getIndex?.(runID)
  if (index === undefined) throw error
  const { taskID: indexedTaskID, ...fields } = index
  const taskID = indexedTaskID ?? (await findActiveTask(taskStore, runID))?.taskID
  if (taskID === undefined || (await isUnreadableTask(taskStore, taskID))) throw error
  try {
    await client.tasks.cancel(taskID)
  } catch (cause) {
    throw isTaskNotFound(cause) ? error : cause
  }
  const task = await taskStore.get(taskID)
  if (task === undefined) throw error
  return { runID, label: runID, state: task.status, plan: { tools: [] }, ...fields }
}
