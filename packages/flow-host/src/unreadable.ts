import type { ContextClient } from '@mokei/context-client'
import { TaskErrors, type TaskRecord, type TaskStore } from '@mokei/context-server'
import { isTerminalRunState } from '@mokei/flow-client'

import { RunErrors } from './error-registry.js'
import { isTaskNotFound } from './run-helpers.js'
import type { RunRecordUnreadableError, RunStore } from './run-store.js'
import type { FlowRunSnapshot } from './types.js'

export const FLOW_RUN_META = 'dev.mokei/flow-run'

export async function isUnreadableTask(taskStore: TaskStore, taskID: string): Promise<boolean> {
  try {
    await taskStore.get(taskID)
    return false
  } catch (error) {
    return TaskErrors.isDirect(error, 'TASK_RECORD_UNREADABLE')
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
    if (RunErrors.isDirect(error, 'RUN_RECORD_UNREADABLE')) return 'unreadable'
    throw error
  }
}

async function listRunTaskIDs(store: RunStore): Promise<Array<string>> {
  if (store.listTaskIDs !== undefined) return store.listTaskIDs()
  const runs = await store.list({})
  return runs.flatMap((run) => (run.taskID === undefined ? [] : [run.taskID]))
}

export async function hasUnclaimedUnreadableTask(params: {
  store: RunStore
  taskStore: TaskStore
}): Promise<boolean> {
  const unreadable = (await params.taskStore.listUnreadableIDs?.()) ?? []
  if (unreadable.length === 0) return false
  const claimed = new Set(await listRunTaskIDs(params.store))
  return unreadable.some((taskID) => !claimed.has(taskID))
}

async function listActiveTasks(taskStore: TaskStore): Promise<Map<unknown, TaskRecord>> {
  const tasks = await taskStore.list({ status: ['working', 'input_required'] })
  return new Map(tasks.map((task) => [task.requestMeta?.[FLOW_RUN_META], task]))
}

export type UnlinkedTasks = { active: Map<unknown, TaskRecord>; hasUnreadable: boolean }

export async function findUnlinkedTasks(params: {
  store: RunStore
  taskStore: TaskStore
}): Promise<UnlinkedTasks> {
  const [active, hasUnreadable] = await Promise.all([
    listActiveTasks(params.taskStore),
    hasUnclaimedUnreadableTask(params),
  ])
  return { active, hasUnreadable }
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
  const taskID = indexedTaskID ?? (await listActiveTasks(taskStore)).get(runID)?.taskID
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
