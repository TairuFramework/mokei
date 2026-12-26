import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { HozonDB } from '@hozon/db'
import { openMokeiDatabase } from '@mokei/app-node'
import { TaskRecordUnreadableError } from '@mokei/context-server'
import {
  createFlowHost,
  type FlowHost,
  pruneRuns,
  RunRecordUnreadableError,
  type RunStore,
} from '@mokei/flow-host'
import { Session } from '@mokei/session'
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

async function startHost(database: HozonDB): Promise<FlowHost> {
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
  cleanups.push(() => session.dispose())
  const host = await createFlowHost({
    session,
    flows: [inputFlow, nullFlow, failingFlow, guardedFlow],
    predictor,
    approval: { allow: ['local:fail'] },
    runStore: await getFlowRunStore(database),
    taskStore: await getFlowTaskStore(database),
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
  await expect(second.cancel(brokenRun)).rejects.toBeInstanceOf(RunRecordUnreadableError)
  expect(rows()).toEqual(before)
  await expect(second.cancel(brokenTask)).rejects.toThrow('Stored task cannot be read')
  expect(readRow(taskPlace)).toEqual(before[1])
  expect((await second.get(brokenTask))?.state).toBe('input_required')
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
