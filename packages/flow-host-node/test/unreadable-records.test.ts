import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { HozonDB } from '@hozon/db'
import { openMokeiDatabase } from '@mokei/app-node'
import { TaskRecordUnreadableError, type TaskStore } from '@mokei/context-server'
import {
  createFlowHost,
  type FlowHost,
  pruneRuns,
  RunRecordUnreadableError,
  type RunStore,
} from '@mokei/flow-host'
import { type LocalToolExecute, Session } from '@mokei/session'
import type { FlowDefinition } from '@sozai/flow-graph'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import {
  createFlowTraceStore,
  flowStoreDefinitions,
  getFlowRunStore,
  getFlowTaskStore,
} from '../src/index.js'
import { inputFlow, predictor } from './support/input-flow.js'
import { logRecord, runRecord, spanRecord, taskRecord } from './support/records.js'

vi.setConfig({ testTimeout: 30_000 })

const SECRET = 'do-not-show'
const ALL_STATUSES = ['working', 'input_required', 'completed', 'failed', 'cancelled'] as const

const nullFlow: FlowDefinition = {
  id: 'null-output',
  name: 'Null output',
  version: 1,
  start: 'done',
  nodes: { done: { kind: 'end', outcome: 'done', output: { nothing: { value: null } } } },
}
const failingFlow: FlowDefinition = {
  id: 'failing',
  name: 'Failing',
  version: 1,
  start: 'fail',
  nodes: {
    fail: { kind: 'tool', tool: 'local:fail', args: {}, next: 'done' },
    done: { kind: 'end' },
  },
}
const slowFlow: FlowDefinition = {
  id: 'slow',
  name: 'Slow',
  version: 1,
  start: 'work',
  nodes: {
    work: { kind: 'tool', tool: 'local:slow', args: {}, next: 'done' },
    done: { kind: 'end' },
  },
}
const guardedFlow: FlowDefinition = {
  id: 'guarded',
  name: 'Guarded',
  version: 1,
  start: 'echo',
  nodes: {
    echo: { kind: 'tool', tool: 'local:echo', args: {}, next: 'done' },
    done: { kind: 'end' },
  },
}

let directory: string
let path: string
const cleanups: Array<() => Promise<void>> = []

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'flow-unreadable-'))
  path = join(directory, 'mokei.db')
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  rmSync(directory, { recursive: true, force: true })
})

async function open(): Promise<HozonDB> {
  const database = await openMokeiDatabase({ path, stores: flowStoreDefinitions })
  cleanups.push(() => database.close())
  return database
}

type LocalToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean }

async function startHost(
  database: HozonDB,
  options: { slow?: LocalToolExecute; wrapTasks?: (store: TaskStore) => TaskStore } = {},
): Promise<FlowHost> {
  const { slow = () => ({ content: [] }), wrapTasks = (store) => store } = options
  const session = new Session({ elicit: true, tasks: true })
  for (const name of ['echo', 'fail']) {
    session.contextHost.addLocalTool({
      name,
      inputSchema: { type: 'object' },
      execute: () => ({
        content: [{ type: 'text', text: name }],
        isError: name === 'fail',
      }),
    })
  }
  session.contextHost.addLocalTool({
    name: 'slow',
    inputSchema: { type: 'object' },
    execute: slow,
  })
  cleanups.push(() => session.dispose())
  const host = await createFlowHost({
    session,
    flows: [inputFlow, nullFlow, failingFlow, guardedFlow, slowFlow],
    predictor,
    approval: { allow: ['local:fail', 'local:slow'] },
    runStore: await getFlowRunStore(database),
    taskStore: wrapTasks(await getFlowTaskStore(database)),
    pollMs: 10,
  })
  cleanups.push(() => host.dispose())
  return host
}

async function waitForState(host: FlowHost, runID: string, state: string): Promise<void> {
  await vi.waitFor(async () => expect((await host.get(runID))?.state).toBe(state), {
    timeout: 10_000,
  })
}

type RowParams = { table: 'mokei_flow_runs' | 'mokei_flow_tasks'; id: string }

function idColumn(table: RowParams['table']): string {
  return table === 'mokei_flow_runs' ? 'run_id' : 'task_id'
}

function writeData({ table, id, data }: RowParams & { data: string }): void {
  const raw = new DatabaseSync(path)
  try {
    raw.prepare(`UPDATE ${table} SET data = ? WHERE ${idColumn(table)} = ?`).run(data, id)
  } finally {
    raw.close()
  }
}

function readRow({ table, id }: RowParams): Record<string, unknown> | undefined {
  const raw = new DatabaseSync(path, { readOnly: true })
  try {
    return raw.prepare(`SELECT * FROM ${table} WHERE ${idColumn(table)} = ?`).get(id)
  } finally {
    raw.close()
  }
}

async function caught(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error) return error
  }
  throw new Error('Expected a rejection')
}

test('reads the runs and tasks that a host stores, in every state', async () => {
  const database = await open()
  const host = await startHost(database)
  const completed = await host.start({ flow: 'null-output' })
  await waitForState(host, completed.runID, 'completed')
  const failed = await host.start({ flow: 'failing' })
  await waitForState(host, failed.runID, 'failed')
  const waiting = await host.start({ flow: 'input' })
  await waitForState(host, waiting.runID, 'input_required')
  const cancelled = await host.start({ flow: 'input', label: 'cancel me' })
  await waitForState(host, cancelled.runID, 'input_required')
  await host.cancel(cancelled.runID)
  await host.start({ flow: 'guarded' })
  const denied = await host.start({ definition: guardedFlow })
  await host.inbox.decline(`${denied.runID}:approval`)

  const second = await open()
  const runs = await (await getFlowRunStore(second)).list({})
  expect(runs.map((run) => run.state).sort()).toEqual([
    'awaiting_approval',
    'cancelled',
    'completed',
    'denied',
    'failed',
    'input_required',
  ])
  expect(runs.find((run) => run.state === 'completed')?.result?.output).toEqual({ nothing: null })
  const tasks = await (await getFlowTaskStore(second)).list({ status: [...ALL_STATUSES] })
  expect(tasks.map((task) => task.status).sort()).toEqual([
    'cancelled',
    'completed',
    'completed',
    'input_required',
  ])
  expect(tasks.every((task) => task.ttlMs === null)).toBe(true)
})

test.each([
  ['cut text', `{"runID":"${SECRET}`],
  ['a plan without tools', JSON.stringify({ ...runRecord(), label: SECRET, plan: {} })],
])('keeps a run stored as %s and leaves it out of lists', async (_name, data) => {
  const runs: RunStore = await getFlowRunStore(await open())
  await runs.create(runRecord())
  await runs.create(runRecord({ runID: 'run-two' }))
  const place = { table: 'mokei_flow_runs', id: 'run-one' } as const
  writeData({ ...place, data })

  const error = await caught(runs.get('run-one'))
  expect(error).toBeInstanceOf(RunRecordUnreadableError)
  expect(`${error.message} ${error.cause}`).not.toContain(SECRET)
  await expect(runs.update('run-one', { state: 'failed' }, { revision: 0 })).rejects.toBeInstanceOf(
    RunRecordUnreadableError,
  )
  await expect(runs.create(runRecord())).rejects.toThrow('Run already exists')
  expect((await runs.list({})).map((run) => run.runID)).toEqual(['run-two'])
  expect(readRow(place)).toMatchObject({ data, revision: 0, state: 'working' })
})

test.each([
  ['cut text', `{"taskID":"${SECRET}`],
  ['a time that is not a date', JSON.stringify({ ...taskRecord(), createdAt: SECRET })],
])('keeps a task stored as %s and leaves it out of lists', async (_name, data) => {
  const tasks = await getFlowTaskStore(await open())
  await tasks.create(taskRecord())
  await tasks.create(taskRecord({ taskID: 'task-two' }))
  const place = { table: 'mokei_flow_tasks', id: 'task-one' } as const
  writeData({ ...place, data })

  const error = await caught(tasks.get('task-one'))
  expect(error).toBeInstanceOf(TaskRecordUnreadableError)
  expect(`${error.message} ${error.cause}`).not.toContain(SECRET)
  await expect(
    tasks.update('task-one', { status: 'failed' }, { revision: 0 }),
  ).rejects.toBeInstanceOf(TaskRecordUnreadableError)
  expect((await tasks.list({ status: ['working'] })).map((task) => task.taskID)).toEqual([
    'task-two',
  ])
  expect(readRow(place)).toMatchObject({ data, revision: 0, status: 'working' })
})

test('a host starts and keeps rows that it cannot read, and recovers the others', async () => {
  const database = await open()
  const first = await startHost(database)
  const runIDs: Array<string> = []
  for (const label of ['broken run', 'broken task', 'readable']) {
    const { runID } = await first.start({ flow: 'input', label })
    await waitForState(first, runID, 'input_required')
    runIDs.push(runID)
  }
  const [brokenRun = '', brokenTask = '', readable = ''] = runIDs
  await first.dispose()
  const taskID = (await (await getFlowRunStore(database)).get(brokenTask))?.taskID ?? ''
  const runPlace = { table: 'mokei_flow_runs', id: brokenRun } as const
  const taskPlace = { table: 'mokei_flow_tasks', id: taskID } as const
  writeData({ ...runPlace, data: '{' })
  writeData({ ...taskPlace, data: '{' })
  const rows = () => [
    readRow(runPlace),
    readRow(taskPlace),
    readRow({ table: 'mokei_flow_runs', id: brokenTask }),
  ]
  const before = rows()

  const second = await startHost(await open())
  expect((await second.list()).map((run) => run.runID).sort()).toEqual(
    [brokenTask, readable].sort(),
  )
  expect(second.inbox.list().map((item) => item.runID)).toEqual([readable])
  await second.inbox.answer(`${second.inbox.list()[0]?.id}`, { value: 'Ada' })
  await waitForState(second, readable, 'completed')
  expect(rows()).toEqual(before)
  expect((await second.cancel(brokenTask)).state).toBe('cancelled')
  expect(readRow(taskPlace)).toEqual(before[1])
  expect((await second.get(brokenTask))?.state).toBe('cancelled')
})

async function storeWorkingRun(): Promise<{ runID: string; taskID: string; data: string }> {
  const database = await open()
  const started = vi.fn()
  const first = await startHost(database, {
    slow: () => {
      started()
      return new Promise(() => {})
    },
  })
  const { runID } = await first.start({ flow: 'slow' })
  await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(1), { timeout: 10_000 })
  await first.dispose()
  const row = readRow({ table: 'mokei_flow_runs', id: runID })
  const taskID = `${row?.task_id}`
  expect(readRow({ table: 'mokei_flow_tasks', id: taskID })?.status).toBe('working')
  return { runID, taskID, data: `${row?.data}` }
}

test('a task whose run cannot be read is held until the run is repaired', async () => {
  const { runID, taskID, data } = await storeWorkingRun()
  const runPlace = { table: 'mokei_flow_runs', id: runID } as const
  const taskPlace = { table: 'mokei_flow_tasks', id: taskID } as const
  writeData({ ...runPlace, data: '{' })
  const before = [readRow(runPlace), readRow(taskPlace)]
  const slow = vi.fn(async (): Promise<LocalToolResult> => ({ content: [] }))

  const second = await startHost(await open(), { slow })
  const other = await second.start({ flow: 'slow' })
  await waitForState(second, other.runID, 'completed')
  expect(slow).toHaveBeenCalledTimes(1)
  expect([readRow(runPlace), readRow(taskPlace)]).toEqual(before)
  await second.dispose()

  writeData({ ...runPlace, data })
  const third = await startHost(await open(), { slow })
  await waitForState(third, runID, 'completed')
  expect(slow).toHaveBeenCalledTimes(2)
})

test('cancelling a run that cannot be read cancels its held task', async () => {
  const { runID, taskID, data } = await storeWorkingRun()
  const runPlace = { table: 'mokei_flow_runs', id: runID } as const
  writeData({ ...runPlace, data: '{' })
  const before = readRow(runPlace)
  const slow = vi.fn(async (): Promise<LocalToolResult> => ({ content: [] }))

  const host = await startHost(await open(), { slow })
  expect(await host.cancel(runID)).toMatchObject({ runID, state: 'cancelled' })
  expect(readRow({ table: 'mokei_flow_tasks', id: taskID })?.status).toBe('cancelled')
  expect(readRow(runPlace)).toEqual(before)
  await host.dispose()

  writeData({ ...runPlace, data })
  const next = await startHost(await open(), { slow })
  await waitForState(next, runID, 'cancelled')
  expect(slow).not.toHaveBeenCalled()
})

test('a run without a task ID stays as it is while a task cannot be read', async () => {
  const { runID, taskID } = await storeWorkingRun()
  const database = await open()
  const runs = await getFlowRunStore(database)
  const revision = (await runs.get(runID))?.revision ?? -1
  await runs.update(runID, { taskID: undefined, state: 'working' }, { revision })
  writeData({ table: 'mokei_flow_tasks', id: taskID, data: '{' })
  const before = readRow({ table: 'mokei_flow_runs', id: runID })

  const host = await startHost(await open())
  expect(readRow({ table: 'mokei_flow_runs', id: runID })).toEqual(before)
  expect((await host.cancel(runID)).state).toBe('cancelled')
  expect(readRow({ table: 'mokei_flow_tasks', id: taskID })?.data).toBe('{')
})

test.each(['with', 'without'] as const)(
  'the repaired task of a cancelled run %s a task ID never runs again',
  async (link) => {
    const { runID, taskID } = await storeWorkingRun()
    if (link === 'without') {
      const runs = await getFlowRunStore(await open())
      const revision = (await runs.get(runID))?.revision ?? -1
      await runs.update(runID, { taskID: undefined, state: 'working' }, { revision })
    }
    const taskPlace = { table: 'mokei_flow_tasks', id: taskID } as const
    const data = `${readRow(taskPlace)?.data}`
    writeData({ ...taskPlace, data: '{' })
    const slow = vi.fn(async (): Promise<LocalToolResult> => ({ content: [] }))
    const first = await startHost(await open(), { slow })
    expect((await first.cancel(runID)).state).toBe('cancelled')
    await first.dispose()
    const database = await open()
    const pruned = await pruneRuns({
      runStore: await getFlowRunStore(database),
      taskStore: await getFlowTaskStore(database),
      traceStore: createFlowTraceStore(database),
      before: Date.now() + 1000,
    })
    expect(pruned.runs).toBe(0)
    writeData({ ...taskPlace, data })

    const second = await startHost(await open(), {
      slow,
      wrapTasks: (store) => ({
        ...store,
        update: (id, patch, options) => {
          return patch.status === 'cancelled'
            ? Promise.reject(new Error('disk full'))
            : store.update(id, patch, options)
        },
      }),
    })
    const other = await second.start({ flow: 'null-output' })
    await waitForState(second, other.runID, 'completed')
    expect(slow).not.toHaveBeenCalled()
    expect(readRow(taskPlace)?.status).toBe('working')
    await second.dispose()

    const third = await startHost(await open(), { slow })
    expect(readRow(taskPlace)?.status).toBe('cancelled')
    expect((await third.get(runID))?.state).toBe('cancelled')
    await third.dispose()
    const fourth = await startHost(await open(), { slow })
    await waitForState(fourth, (await fourth.start({ flow: 'slow' })).runID, 'completed')
    expect(slow).toHaveBeenCalledTimes(1)
    expect((await fourth.get(runID))?.state).toBe('cancelled')
  },
)

test('cancelling a run aborts its tool when the task can no longer be read', async () => {
  const signals: Array<AbortSignal | undefined> = []
  const host = await startHost(await open(), {
    slow: ({ signal }) => {
      signals.push(signal)
      return new Promise(() => {})
    },
  })
  const { runID } = await host.start({ flow: 'slow' })
  await vi.waitFor(() => expect(signals).toHaveLength(1), { timeout: 10_000 })
  const taskID = `${readRow({ table: 'mokei_flow_runs', id: runID })?.task_id}`
  writeData({ table: 'mokei_flow_tasks', id: taskID, data: '{' })
  expect((await host.cancel(runID)).state).toBe('cancelled')
  await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true))
})

test('a run without a task ID fails when each unreadable task belongs to another run', async () => {
  const database = await open()
  const runs = await getFlowRunStore(database)
  await (await getFlowTaskStore(database)).create(taskRecord())
  await runs.create(runRecord({ state: 'cancelled', taskID: 'task-one' }))
  await runs.create(runRecord({ runID: 'run-two' }))
  writeData({ table: 'mokei_flow_tasks', id: 'task-one', data: '{' })

  const host = await startHost(await open())
  expect((await host.get('run-two'))?.state).toBe('failed')
})

test('a task that cannot be read stops pruning only while no stored run has its ID', async () => {
  const database = await open()
  const runStore = await getFlowRunStore(database)
  const taskStore = await getFlowTaskStore(database)
  await taskStore.create(taskRecord())
  await runStore.create(runRecord({ state: 'working', taskID: 'task-one' }))
  await runStore.create(runRecord({ runID: 'run-two', state: 'failed' }))
  await runStore.create(runRecord({ runID: 'run-three', state: 'cancelled' }))
  writeData({ table: 'mokei_flow_tasks', id: 'task-one', data: '{' })
  writeData({ table: 'mokei_flow_runs', id: 'run-one', data: '{' })
  const params = { runStore, taskStore, traceStore: createFlowTraceStore(database), before: 1000 }
  expect(await pruneRuns(params)).toMatchObject({ runs: 2, skipped: 0 })

  await runStore.delete('run-one')
  await runStore.create(runRecord({ runID: 'run-four', state: 'failed' }))
  await runStore.create(runRecord({ runID: 'run-five', state: 'failed' }))
  const listUnreadableIDs = vi.fn(async () => (await taskStore.listUnreadableIDs?.()) ?? [])
  expect(
    await pruneRuns({ ...params, taskStore: { ...taskStore, listUnreadableIDs } }),
  ).toMatchObject({ runs: 0, skipped: 2 })
  expect(listUnreadableIDs).toHaveBeenCalledTimes(1)
})

test('pruning keeps the trace of a run that cannot be read', async () => {
  const database = await open()
  const runStore = await getFlowRunStore(database)
  const taskStore = await getFlowTaskStore(database)
  const traceStore = createFlowTraceStore(database)
  await runStore.create(runRecord({ state: 'completed', traceID: 'trace-one' }))
  await runStore.create(
    runRecord({ runID: 'run-two', state: 'completed', traceID: 'trace-two', updatedAt: 20 }),
  )
  for (const traceID of ['trace-one', 'trace-two', 'trace-orphan']) {
    await traceStore.addSpans([spanRecord({ traceID, spanID: traceID })])
    await traceStore.addLogs([logRecord({ traceID })])
  }
  writeData({ table: 'mokei_flow_runs', id: 'run-one', data: '{' })

  expect(await pruneRuns({ runStore, taskStore, traceStore, before: 1000 })).toEqual({
    runs: 1,
    skipped: 0,
    spans: 2,
    logs: 2,
  })
  expect((await traceStore.getTrace('trace-one')).spans).toHaveLength(1)
  expect(readRow({ table: 'mokei_flow_runs', id: 'run-one' })?.data).toBe('{')
})
