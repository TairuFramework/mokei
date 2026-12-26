import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { HozonDB } from '@hozon/db'
import type { TraceSummary, TracesListParams } from '@mokei/host-protocol'
import { afterEach, beforeEach, expect, test } from 'vitest'

import { getTraceIndexStore, openMokeiDatabase, type TraceIndexStore } from '../src/index.js'

let db: HozonDB
let store: TraceIndexStore
beforeEach(async () => {
  db = await openMokeiDatabase({ path: ':memory:' })
  store = await getTraceIndexStore(db)
})
afterEach(async () => {
  await db.close()
})

function summary(traceID: string, patch: Partial<TraceSummary> = {}): TraceSummary {
  return {
    traceID,
    rootSpanID: `root-${traceID}`,
    kind: 'flow',
    name: 'Example flow',
    active: false,
    outcome: 'ok',
    startTime: 100,
    attributes: {},
    spanCount: 2,
    errorCount: 0,
    droppedCount: 0,
    revision: 1,
    ...patch,
  }
}

test('round-trips every field and absent optional fields', async () => {
  const full = summary('full', {
    active: true,
    outcome: null,
    activeSegmentSpanID: 'segment',
    endTime: 200.5,
    startTime: 100.25,
    attributes: {
      'mokei.run.id': 'run',
      'mokei.flow.id': 'flow',
      'mokei.context.id': 'ctx',
      label: 'label',
    },
    errorCount: 1,
    droppedCount: 3,
  })
  await store.upsert([full, summary('minimal')])
  expect(await store.get('full')).toEqual(full)
  expect(await store.get('minimal')).toEqual(summary('minimal'))
  expect(await store.get('missing')).toBeUndefined()
  await store.upsert([])
})

test('preserves JSON-looking string attributes through get and list', async () => {
  const trace = summary('trace', { attributes: { label: '{"a":1}', 'mokei.flow.id': '[1,2]' } })
  await store.upsert([trace])
  expect(await store.get('trace')).toEqual(trace)
  expect((await store.list({ limit: 10 })).traces).toEqual([trace])
})

test.each([
  ['cut text', '{"label":"x'],
  ['a label that is not text', '{"label":1}'],
])('reads a trace whose attributes hold %s without attributes', async (_name, attributes) => {
  const directory = await mkdtemp(join(tmpdir(), 'mokei-trace-index-'))
  const path = join(directory, 'mokei.db')
  const database = await openMokeiDatabase({ path })
  try {
    const traces = await getTraceIndexStore(database)
    await traces.upsert([summary('one', { attributes: { label: 'x' } }), summary('two')])
    const raw = new DatabaseSync(path)
    raw.prepare('UPDATE mokei_traces SET attributes = ? WHERE trace_id = ?').run(attributes, 'one')
    raw.close()
    expect(await traces.get('one')).toEqual(summary('one'))
    expect((await traces.list({ limit: 10 })).traces).toHaveLength(2)
  } finally {
    await database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('replaces rows only for a higher revision, including duplicates in a batch', async () => {
  await store.upsert([summary('trace', { revision: 3, endTime: 150 })])
  await store.upsert([
    summary('trace', { revision: 2 }),
    summary('trace', { revision: 3, name: 'stale' }),
  ])
  expect(await store.get('trace')).toEqual(summary('trace', { revision: 3, endTime: 150 }))
  const next = summary('trace', { revision: 4, active: true, outcome: null })
  await store.upsert([next, summary('trace', { revision: 1 })])
  expect(await store.get('trace')).toEqual(next)
})

async function seed() {
  await store.upsert([
    summary('a', { startTime: 100, name: 'Alpha 100%_done' }),
    summary('b', { startTime: 200, kind: 'mcp', name: 'ALPHA call', outcome: 'error' }),
    summary('c', { startTime: 200, kind: 'context', name: 'Beta', active: true, outcome: null }),
    summary('d', { startTime: 300, kind: 'step', name: 'Alpha step', outcome: 'interrupted' }),
  ])
}

test('filters kind, active, nullable outcome, literal case-insensitive name and inclusive time bounds', async () => {
  await seed()
  const cases: Array<[Partial<TracesListParams>, Array<string>]> = [
    [{ kind: 'mcp' }, ['b']],
    [{ active: true }, ['c']],
    [{ active: false }, ['d', 'b', 'a']],
    [{ outcome: 'error' }, ['b']],
    [{ outcome: null }, ['c']],
    [{ outcome: 'ok' }, ['a']],
    [{ outcome: 'interrupted' }, ['d']],
    [{ name: 'alpha' }, ['d', 'b', 'a']],
    [{ name: '%_done' }, ['a']],
    [{ since: 200, until: 200 }, ['c', 'b']],
    [{ kind: 'flow', active: false, outcome: 'ok', name: 'ALPHA', since: 100, until: 100 }, ['a']],
  ]
  for (const [params, expected] of cases) {
    expect((await store.list({ limit: 10, ...params })).traces.map((row) => row.traceID)).toEqual(
      expected,
    )
  }
})

test('matches non-ASCII names using JavaScript case folding', async () => {
  await store.upsert([summary('unicode', { name: 'Éclair' })])
  expect(
    (await store.list({ limit: 10, name: 'éclair' })).traces.map((row) => row.traceID),
  ).toEqual(['unicode'])
  expect(
    (await store.list({ limit: 10, name: 'ÉCLAIR' })).traces.map((row) => row.traceID),
  ).toEqual(['unicode'])
})

test('pages newest first with descending trace IDs breaking timestamp ties', async () => {
  await seed()
  const first = await store.list({ limit: 2 })
  expect(first.traces.map((row) => row.traceID)).toEqual(['d', 'c'])
  expect(first.cursor).toBeTypeOf('string')
  const second = await store.list({ limit: 2, cursor: first.cursor })
  expect(second.traces.map((row) => row.traceID)).toEqual(['b', 'a'])
  expect(second.cursor).toBeUndefined()
  expect(await store.list({ limit: 0 })).toEqual({ traces: [] })
})

test('interrupts only active rows, clears the open segment and increments their revisions once', async () => {
  await seed()
  await store.upsert([
    summary('e', { active: true, outcome: null, revision: 8, activeSegmentSpanID: 'open' }),
  ])
  expect((await store.listActiveIDs()).sort()).toEqual(['c', 'e'])
  expect(await store.markInterrupted()).toBe(2)
  expect(await store.get('e')).toEqual(summary('e', { outcome: 'interrupted', revision: 9 }))
  expect(await store.get('c')).toEqual(
    summary('c', {
      startTime: 200,
      kind: 'context',
      name: 'Beta',
      outcome: 'interrupted',
      revision: 2,
    }),
  )
  expect(await store.get('b')).toEqual(
    summary('b', { startTime: 200, kind: 'mcp', name: 'ALPHA call', outcome: 'error' }),
  )
  expect(await store.listActiveIDs()).toEqual([])
  expect(await store.markInterrupted()).toBe(0)
})

test('deletes older traces while preserving keep IDs and the cutoff boundary', async () => {
  await seed()
  expect(await store.deleteBefore(300, { keepTraceIDs: ['b', 'missing'] })).toBe(1)
  expect((await store.list({ limit: 10 })).traces.map((row) => row.traceID)).toEqual([
    'd',
    'c',
    'b',
  ])
  expect(await store.deleteBefore(300, { keepTraceIDs: [] })).toBe(1)
  expect(await store.get('c')).toBeDefined()
  expect(await store.get('d')).toBeDefined()
  expect(await store.deleteBefore(400)).toBe(1)
})

test('keeps inactive summaries whose end time is after the cutoff', async () => {
  await store.upsert([summary('spans-cutoff', { startTime: 1, endTime: 20 })])
  expect(await store.deleteBefore(10, { keepTraceIDs: [] })).toBe(0)
  expect(await store.get('spans-cutoff')).toEqual(
    summary('spans-cutoff', { startTime: 1, endTime: 20 }),
  )
})

test('deletes requested traces and returns the number of existing rows', async () => {
  await seed()
  expect(await store.deleteByTrace([])).toBe(0)
  expect(await store.deleteByTrace(['a', 'c', 'missing', 'a'])).toBe(2)
  expect((await store.list({ limit: 10 })).traces.map((row) => row.traceID)).toEqual(['d', 'b'])
})

test('name filter searches span name, label and flow ID as literal case-insensitive text', async () => {
  await store.upsert([
    summary('named', {
      name: 'invoke_workflow',
      attributes: { label: 'Éclair 100%_done!', 'mokei.flow.id': 'Review-Flow' },
    }),
    summary('other'),
  ])
  for (const name of ['INVOKE_WORKFLOW', 'éCLAIR', '100%_done!', 'REVIEW-flow']) {
    expect((await store.list({ limit: 10, name })).traces.map((row) => row.traceID)).toEqual([
      'named',
    ])
  }
  expect((await store.list({ limit: 10, name: 'missing' })).traces).toEqual([])
  await store.upsert([
    summary('named', { revision: 2, name: 'invoke_workflow', attributes: { label: 'New label' } }),
  ])
  expect((await store.list({ limit: 10, name: 'éclair' })).traces).toEqual([])
  expect(
    (await store.list({ limit: 10, name: 'NEW LABEL' })).traces.map((row) => row.traceID),
  ).toEqual(['named'])
})

test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
  'rejects invalid limit %s',
  async (limit) => {
    await expect(store.list({ limit })).rejects.toThrow(
      'Trace list limit must be a non-negative integer',
    )
  },
)

test.each([
  'not-base64',
  Buffer.from('not-json').toString('base64'),
  ...[{}, [], [100], [100, 'trace', 'extra'], ['100', 'trace'], [100, 42]].map((value) =>
    Buffer.from(JSON.stringify(value)).toString('base64'),
  ),
])('rejects malformed cursor %s', async (cursor) => {
  await expect(store.list({ limit: 10, cursor })).rejects.toThrow()
})

test('records calls into a trace and prunes them with either end', async () => {
  const store = await getTraceIndexStore(db)
  const call = (spanID: string, traceID: string, contextTraceID: string, startTime: number) => ({
    spanID,
    traceID,
    contextTraceID,
    name: `tools/call ${spanID}`,
    startTime,
    endTime: startTime + 1,
    outcome: 'ok' as const,
  })
  await store.addCalls([
    call('s1', 'flow-a', 'ctx', 10),
    call('s2', 'flow-b', 'ctx', 20),
    call('s3', 'flow-a', 'other', 30),
  ])
  await store.addCalls([{ ...call('s2', 'flow-b', 'ctx', 20), outcome: 'error' }])
  expect(await store.listCalls('ctx', 10)).toEqual([
    {
      traceID: 'flow-b',
      spanID: 's2',
      name: 'tools/call s2',
      startTime: 20,
      endTime: 21,
      outcome: 'error',
    },
    {
      traceID: 'flow-a',
      spanID: 's1',
      name: 'tools/call s1',
      startTime: 10,
      endTime: 11,
      outcome: 'ok',
    },
  ])
  expect(await store.listCalls('ctx', 1)).toHaveLength(1)
  expect(await store.listCalls('ctx', 0)).toEqual([])
  await store.deleteByTrace(['flow-a'])
  expect((await store.listCalls('ctx', 10)).map((entry) => entry.spanID)).toEqual(['s2'])
  expect(await store.listCalls('other', 10)).toEqual([])
  await store.addCalls([call('s4', 'flow-c', 'kept', 5)])
  await store.deleteBefore(100, { keepTraceIDs: ['kept'] })
  expect(await store.listCalls('ctx', 10)).toEqual([])
  expect((await store.listCalls('kept', 10)).map((entry) => entry.spanID)).toEqual(['s4'])
})
