import type { HozonDB } from '@hozon/db'
import { getLogStore } from '@hozon/store-log'
import { getTelemetryStore } from '@hozon/store-telemetry'
import type { LogRecord } from '@logtape/logtape'
import { context, ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { TracerProvider } from '@opentelemetry/sdk-trace'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { openMokeiDatabase } from '../src/database.js'
import { getTraceIndexStore } from '../src/trace-index.js'
import {
  LocalTraceRecorder,
  type TraceRecorderEvent,
  type TraceRecorderParams,
} from '../src/trace-recorder.js'

let db: HozonDB
let recorder: LocalTraceRecorder
let provider: TracerProvider
let events: Array<TraceRecorderEvent>
beforeEach(async () => {
  vi.useFakeTimers()
  db = await openMokeiDatabase({ path: ':memory:' })
  events = []
})
afterEach(async () => {
  vi.restoreAllMocks()
  await recorder?.shutdown()
  await db.close()
  vi.useRealTimers()
})
function setup(params: Partial<TraceRecorderParams> = {}) {
  recorder = new LocalTraceRecorder({
    provider: db,
    onEvent: (event) => events.push(event),
    ...params,
  })
  provider = new TracerProvider({ spanProcessors: [recorder] })
  return provider.getTracer('recorder-test')
}
async function settle() {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('emits span:start then span:end then trace:summary in order', async () => {
  const span = setup().startSpan('root', {
    attributes: {
      'mokei.root': true,
      'mokei.kind': 'flow',
      'mokei.run.id': 'run',
      'mokei.run.label': 'label',
    },
  })
  await settle()
  expect(events.map((event) => event.type)).toEqual(['span:start', 'trace:summary'])
  events.length = 0
  span.end()
  expect(events.map((event) => event.type)).toEqual(['span:end', 'trace:summary'])
  expect(recorder.snapshot().summaries[0]).toMatchObject({
    kind: 'flow',
    attributes: { 'mokei.run.id': 'run', label: 'label' },
    active: false,
    outcome: 'ok',
    spanCount: 1,
    revision: 2,
  })
})

test('flush writes spans and summaries in one transaction', async () => {
  const span = setup().startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  span.end()
  const transaction = vi.spyOn(db, 'withTransaction')
  await settle()
  await recorder.forceFlush()
  expect(transaction).toHaveBeenCalledOnce()
  const traceID = span.spanContext().traceId
  expect(await (await getTelemetryStore(db)).getSpans(traceID)).toHaveLength(1)
  expect(await (await getTraceIndexStore(db)).get(traceID)).toMatchObject({
    spanCount: 1,
    revision: 2,
  })
  expect(recorder.snapshot()).toEqual({ open: [], spans: [], logs: [], summaries: [] })
})

test('flushes at 200 entries without waiting for the interval', async () => {
  const tracer = setup()
  const transaction = vi.spyOn(db, 'withTransaction')
  for (let i = 0; i < 199; i++) tracer.startSpan(`span-${i}`).end()
  await settle()
  expect(transaction).not.toHaveBeenCalled()
  const last = tracer.startSpan('span-200')
  await vi.advanceTimersByTimeAsync(0)
  last.end()
  await settle()
  await recorder.forceFlush()
  expect(transaction).toHaveBeenCalledOnce()
  expect(recorder.snapshot().spans).toHaveLength(0)
})

test('flushes at the interval', async () => {
  setup()
    .startSpan('root', { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } })
    .end()
  await vi.advanceTimersByTimeAsync(250)
  await settle()
  await recorder.forceFlush()
  expect(recorder.snapshot().spans).toHaveLength(0)
})

test('write failure retries at 250/1000/4000 ms, then drops and increments droppedCount', async () => {
  const reportError = vi.fn()
  const span = setup({ reportError, flushIntervalMs: 60000 }).startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  span.end()
  const store = await getTelemetryStore(db)
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'withTransaction').mockImplementation(async (fn) => fn(db))
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'telemetry' ? store : getStore(name),
  )
  const add = vi.spyOn(store, 'addSpans').mockRejectedValue(new Error('write failed'))
  const flush = recorder.forceFlush()
  await settle()
  expect(add).toHaveBeenCalledTimes(1)
  for (const [delay, count] of [
    [250, 2],
    [1000, 3],
    [4000, 4],
  ] as Array<[number, number]>) {
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(add).toHaveBeenCalledTimes(count - 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(add).toHaveBeenCalledTimes(count)
  }
  await flush
  expect(recorder.info()).toEqual({ droppedCount: 1, lostSummaryCount: 0 })
  expect(recorder.snapshot().summaries[0]).toMatchObject({ droppedCount: 1, revision: 3 })
  expect(reportError).toHaveBeenCalled()
  add.mockRestore()
  await settle()
  await recorder.forceFlush()
  expect(await (await getTraceIndexStore(db)).get(span.spanContext().traceId)).toMatchObject({
    droppedCount: 1,
  })
})

test('queue overflow drops the oldest entries and counts them', async () => {
  const tracer = setup({ queueLimit: 2, flushBatchSize: 10, reportError: vi.fn() })
  const spans = ['first', 'second', 'third'].map((name) => {
    const span = tracer.startSpan(name, {
      attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
    })
    span.end()
    return span
  })
  await settle()
  expect(recorder.snapshot().spans.map((span) => span.name)).toEqual(['second', 'third'])
  expect(recorder.info().droppedCount).toBe(1)
  expect(recorder.snapshot(spans[0]?.spanContext().traceId).summaries[0]?.droppedCount).toBe(1)
})

test('dirty-summary cap drops the oldest inactive summary and increments lostSummaryCount; active summaries are kept', async () => {
  const tracer = setup({ dirtySummaryLimit: 2, reportError: vi.fn() })
  const active = tracer.startSpan('active', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  await settle()
  tracer.startSpan('old', { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } }).end()
  await settle()
  tracer.startSpan('new', { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } }).end()
  await settle()
  expect(recorder.snapshot().summaries.map((summary) => summary.name)).toEqual(['active', 'new'])
  expect(recorder.info().lostSummaryCount).toBe(1)
  active.end()
})

test('snapshot returns entries until their transaction commits, and an entry committed mid-read is returned once after merge', async () => {
  const span = setup().startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  span.end()
  const entered = deferred()
  const release = deferred()
  const transaction = db.withTransaction.bind(db)
  vi.spyOn(db, 'withTransaction').mockImplementation((fn) =>
    transaction(async (tx) => {
      await fn(tx)
      entered.resolve()
      await release.promise
    }),
  )
  const flush = recorder.forceFlush()
  await entered.promise
  const snapshot = recorder.snapshot(span.spanContext().traceId)
  expect(snapshot.spans).toHaveLength(1)
  release.resolve()
  await flush
  const stored = await (await getTelemetryStore(db)).getSpans(span.spanContext().traceId)
  const merged = new Map([...snapshot.spans, ...stored].map((span) => [span.spanID, span]))
  expect(merged.size).toBe(1)
  expect(snapshot.summaries).toHaveLength(1)
  expect(recorder.snapshot().spans).toHaveLength(0)
})

test('resume segment reactivates the persisted row, keeping rootSpanID and continuing revision', async () => {
  const tracer = setup()
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  root.end()
  await settle()
  await recorder.forceFlush()
  const resume = tracer.startSpan(
    'invoke_workflow',
    { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } },
    trace.setSpan(ROOT_CONTEXT, root),
  )
  await settle()
  expect(recorder.snapshot().summaries[0]).toMatchObject({
    rootSpanID: root.spanContext().spanId,
    activeSegmentSpanID: resume.spanContext().spanId,
    active: true,
    outcome: null,
    spanCount: 1,
    revision: 3,
  })
  expect(recorder.snapshot().summaries[0]?.endTime).toBeUndefined()
  resume.end()
  await settle()
  await recorder.forceFlush()
  expect(await (await getTraceIndexStore(db)).get(root.spanContext().traceId)).toMatchObject({
    spanCount: 2,
    revision: 4,
  })
})

test('running trace with a failed child is active with errorCount 1', async () => {
  const tracer = setup()
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  const child = tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, root))
  child.setStatus({ code: SpanStatusCode.ERROR })
  child.end()
  await settle()
  expect(recorder.snapshot().summaries[0]).toMatchObject({
    active: true,
    outcome: null,
    spanCount: 1,
    errorCount: 1,
  })
  root.end()
})

test('unmarked parentless spans and children persist and emit without indexing their trace', async () => {
  const tracer = setup()
  const base = 1_700_000_000_000
  const parent = tracer.startSpan('enkaku.server.handle', { startTime: base })
  const child = tracer.startSpan(
    'child',
    { startTime: base + 1 },
    trace.setSpan(ROOT_CONTEXT, parent),
  )
  const manager = new AsyncLocalStorageContextManager().enable()
  context.setGlobalContextManager(manager)
  try {
    context.with(trace.setSpan(context.active(), child), () => recorder.sink(logRecord()))
  } finally {
    context.disable()
  }
  child.end(base + 2)
  parent.end(base + 3)
  await settle()
  const traceID = parent.spanContext().traceId
  expect(recorder.snapshot(traceID)).toMatchObject({ summaries: [], spans: [{}, {}], logs: [{}] })
  expect(events.map((event) => event.type)).toEqual([
    'span:start',
    'span:start',
    'log',
    'span:end',
    'span:end',
  ])
  await recorder.forceFlush()
  const spans = await (await getTelemetryStore(db)).getSpans(traceID)
  expect(spans.map((span) => span.spanID).sort()).toEqual(
    [parent.spanContext().spanId, child.spanContext().spanId].sort(),
  )
  expect(await (await getLogStore(db)).getTraceLogs(traceID)).toHaveLength(1)
  expect(await (await getTraceIndexStore(db)).get(traceID)).toBeUndefined()
  expect(recorder.snapshot(traceID).summaries).toEqual([])
  expect(events.filter((event) => event.type === 'trace:summary')).toEqual([])
  expect(recorder.info()).toEqual({ droppedCount: 0, lostSummaryCount: 0 })
})

test('non-root end without a recorded root does not synthesise a summary', async () => {
  const tracer = setup()
  const parent = trace.wrapSpanContext({
    traceId: '12345678901234567890123456789012',
    spanId: '1234567890123456',
    traceFlags: 1,
  })
  tracer
    .startSpan('orphan', { startTime: 1_700_000_000_000 }, trace.setSpan(ROOT_CONTEXT, parent))
    .end(1_700_000_000_001)
  await settle()
  expect(recorder.snapshot().summaries).toEqual([])
  await recorder.forceFlush()
  expect(await (await getTraceIndexStore(db)).get(parent.spanContext().traceId)).toBeUndefined()
  expect(await (await getTelemetryStore(db)).getSpans(parent.spanContext().traceId)).toHaveLength(1)
  expect(events.map((event) => event.type)).toEqual(['span:start', 'span:end'])
})

test('dropped unmarked spans and logs do not create summaries', async () => {
  const tracer = setup({ queueLimit: 0, reportError: vi.fn() })
  tracer.startSpan('unmarked', { startTime: 1_700_000_000_000 }).end(1_700_000_000_001)
  withLogSpan(() => recorder.sink(logRecord()))
  await settle()
  await recorder.forceFlush()
  expect(recorder.info()).toEqual({ droppedCount: 2, lostSummaryCount: 0 })
  expect(recorder.snapshot().summaries).toEqual([])
  expect(events.map((event) => event.type)).toEqual(['span:start', 'span:end', 'log'])
  for (const event of events) {
    expect(await (await getTraceIndexStore(db)).get(event.data.traceID)).toBeUndefined()
  }
})

test('sweepInterrupted marks persisted active rows interrupted and bumps revision', async () => {
  const root = setup().startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  await settle()
  await recorder.forceFlush()
  expect(await recorder.sweepInterrupted()).toBe(1)
  expect(await (await getTraceIndexStore(db)).get(root.spanContext().traceId)).toMatchObject({
    active: false,
    outcome: 'interrupted',
    revision: 2,
  })
  expect(await recorder.sweepInterrupted()).toBe(0)
})

test('shutdown flushes the queue', async () => {
  const span = setup().startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  span.end()
  await recorder.shutdown()
  expect(await (await getTelemetryStore(db)).getSpans(span.spanContext().traceId)).toHaveLength(1)
})

test('converts complete spans without exposing ended fields on open spans', async () => {
  const tracer = setup()
  const base = 1_700_000_000_000
  const parent = tracer.startSpan('parent', { startTime: base })
  const span = tracer.startSpan(
    'child',
    {
      startTime: base + 1.25,
      attributes: { text: 'value', values: [1, 2], flag: true },
      links: [{ context: parent.spanContext() }],
    },
    trace.setSpan(ROOT_CONTEXT, parent),
  )
  const open = recorder.snapshot().open.find((entry) => entry.name === 'child')
  expect(open).toMatchObject({
    startTime: base + 1.25,
    parentSpanID: parent.spanContext().spanId,
    links: [{ traceID: parent.spanContext().traceId, spanID: parent.spanContext().spanId }],
  })
  expect(open).not.toHaveProperty('endTime')
  expect(open).not.toHaveProperty('status')
  span.addEvent('event', { detail: 'value' }, base + 2.5)
  span.setStatus({ code: SpanStatusCode.ERROR, message: 'failure' })
  span.end(base + 3.75)
  expect(recorder.snapshot().spans[0]).toMatchObject({
    ...open,
    endTime: base + 3.75,
    status: { code: 2, message: 'failure' },
    events: [{ name: 'event', time: base + 2.5, attributes: { detail: 'value' } }],
  })
  parent.end(base + 4)
})

test('rolls back both stores when a summary write fails', async () => {
  const span = setup({ retryDelaysMs: [], reportError: vi.fn() }).startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  span.end()
  const transaction = db.withTransaction.bind(db)
  vi.spyOn(db, 'withTransaction').mockImplementation((fn) =>
    transaction(async (tx) => {
      const get = tx.getStore.bind(tx)
      vi.spyOn(tx, 'getStore').mockImplementation(async (name) => {
        const store = await get(name)
        if (name === 'trace-index') {
          return {
            upsert: async () => {
              throw new Error('summary write failed')
            },
          }
        }
        return store
      })
      return fn(tx)
    }),
  )
  await settle()
  await recorder.forceFlush()
  expect(await (await getTelemetryStore(db)).getSpans(span.spanContext().traceId)).toEqual([])
  expect(await (await getTraceIndexStore(db)).get(span.spanContext().traceId)).toBeUndefined()
  expect(recorder.info().droppedCount).toBe(1)
  vi.restoreAllMocks()
  await settle()
  await recorder.forceFlush()
  expect(await (await getTraceIndexStore(db)).get(span.spanContext().traceId)).toMatchObject({
    spanCount: 1,
    droppedCount: 1,
  })
})

test('serialises concurrent flushes and retains changes made during a transaction', async () => {
  const tracer = setup()
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  const first = tracer.startSpan('first', {}, trace.setSpan(ROOT_CONTEXT, root))
  first.end()
  const entered = deferred()
  const release = deferred()
  const transaction = db.withTransaction.bind(db)
  const spy = vi.spyOn(db, 'withTransaction').mockImplementationOnce((fn) =>
    transaction(async (tx) => {
      await fn(tx)
      entered.resolve()
      await release.promise
    }),
  )
  const flush = recorder.forceFlush()
  expect(recorder.forceFlush()).toBe(flush)
  await entered.promise
  tracer.startSpan('second', {}, trace.setSpan(ROOT_CONTEXT, root)).end()
  root.end()
  const snapshot = recorder.snapshot()
  expect(snapshot.spans).toHaveLength(3)
  expect(snapshot.summaries[0]?.spanCount).toBe(3)
  release.resolve()
  await flush
  expect(spy).toHaveBeenCalledTimes(2)
  expect(await (await getTelemetryStore(db)).getSpans(root.spanContext().traceId)).toHaveLength(3)
  expect(await (await getTraceIndexStore(db)).get(root.spanContext().traceId)).toMatchObject({
    active: false,
    spanCount: 3,
    revision: 4,
  })
  expect(snapshot.spans).toHaveLength(3)
  expect(recorder.snapshot().spans).toHaveLength(0)
})

test('a resume that ends before hydration continues persisted counts and revisions', async () => {
  const tracer = setup()
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  root.end()
  await settle()
  await recorder.forceFlush()
  events.length = 0
  const resume = tracer.startSpan(
    'resume',
    { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } },
    trace.setSpan(ROOT_CONTEXT, root),
  )
  resume.end()
  await settle()
  await recorder.forceFlush()
  const summaries = events.flatMap((event) => (event.type === 'trace:summary' ? [event.data] : []))
  expect(summaries.map((summary) => summary.revision)).toEqual([4])
  expect(summaries[0]).toMatchObject({
    active: false,
    spanCount: 2,
    rootSpanID: root.spanContext().spanId,
  })
})

test('a non-root end hydrates an existing active summary without changing root metadata', async () => {
  const tracer = setup()
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  await settle()
  await recorder.forceFlush()
  await recorder.shutdown()
  const next = setup()
  next
    .startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, root))
    .setStatus({ code: SpanStatusCode.ERROR })
    .end()
  await settle()
  await recorder.forceFlush()
  expect(await (await getTraceIndexStore(db)).get(root.spanContext().traceId)).toMatchObject({
    active: true,
    outcome: null,
    kind: 'flow',
    name: 'root',
    rootSpanID: root.spanContext().spanId,
    activeSegmentSpanID: root.spanContext().spanId,
    spanCount: 1,
    errorCount: 1,
    revision: 2,
  })
})

test('snapshot immediately after resume excludes the unresolved summary', async () => {
  const tracer = setup()
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  root.end()
  await settle()
  await recorder.forceFlush()
  const store = await getTraceIndexStore(db)
  const persisted = await store.get(root.spanContext().traceId)
  const release = deferred()
  vi.spyOn(store, 'get').mockImplementation(async () => {
    await release.promise
    return persisted
  })
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  const resume = tracer.startSpan(
    'resume',
    { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } },
    trace.setSpan(ROOT_CONTEXT, root),
  )
  try {
    expect(recorder.snapshot().summaries).toEqual([])
    expect(recorder.snapshot().open[0]?.spanID).toBe(resume.spanContext().spanId)
    await settle()
    expect(recorder.snapshot().summaries).toEqual([])
  } finally {
    release.resolve()
    await settle()
  }
  expect(recorder.snapshot().summaries[0]).toMatchObject({
    rootSpanID: persisted?.rootSpanID,
    revision: 3,
    spanCount: 1,
    active: true,
  })
})

test('failed hydration retries without writing provisional summaries and preserves pending changes', async () => {
  const tracer = setup({ flushIntervalMs: 60000, reportError: vi.fn() })
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  root.end()
  await settle()
  await recorder.forceFlush()
  const store = await getTraceIndexStore(db)
  const get = store.get.bind(store)
  const read = vi
    .spyOn(store, 'get')
    .mockRejectedValueOnce(new Error('read failed'))
    .mockImplementation(get)
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  const resume = tracer.startSpan(
    'resume',
    { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } },
    trace.setSpan(ROOT_CONTEXT, root),
  )
  resume.end()
  await settle()
  tracer
    .startSpan('child during retry', {}, trace.setSpan(ROOT_CONTEXT, root))
    .setStatus({ code: SpanStatusCode.ERROR })
    .end()
  await settle()
  await recorder.forceFlush()
  expect(await get(root.spanContext().traceId)).toMatchObject({ revision: 2, spanCount: 1 })
  expect(recorder.snapshot().summaries).toEqual([])
  await vi.advanceTimersByTimeAsync(249)
  expect(read).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  await settle()
  await recorder.forceFlush()
  expect(await get(root.spanContext().traceId)).toMatchObject({
    rootSpanID: root.spanContext().spanId,
    revision: 5,
    spanCount: 3,
    errorCount: 1,
  })
  expect(recorder.info().lostSummaryCount).toBe(0)
})

test('hydration exhaustion uses all retry delays and reports loss without replacing persisted data', async () => {
  const tracer = setup({ flushIntervalMs: 60000, reportError: vi.fn() })
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  root.end()
  await settle()
  await recorder.forceFlush()
  const store = await getTraceIndexStore(db)
  const get = store.get.bind(store)
  const read = vi.spyOn(store, 'get').mockRejectedValue(new Error('read failed'))
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  tracer
    .startSpan(
      'resume',
      { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } },
      trace.setSpan(ROOT_CONTEXT, root),
    )
    .end()
  await settle()
  for (const [index, delay] of [250, 1000, 4000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(read).toHaveBeenCalledTimes(index + 1)
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledTimes(index + 2)
  }
  await settle()
  await recorder.forceFlush()
  expect(recorder.info().lostSummaryCount).toBe(1)
  expect(await get(root.spanContext().traceId)).toMatchObject({ revision: 2, spanCount: 1 })
  expect(recorder.snapshot().summaries).toEqual([])
})

test('stalled hydration retains one delta, bounds unresolved traces and allows unrelated flush and shutdown', async () => {
  const tracer = setup({
    dirtySummaryLimit: 1,
    queueLimit: 2,
    flushBatchSize: 10000,
    reportError: vi.fn(),
  })
  const ready = tracer.startSpan('ready', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  await settle()
  const store = await getTraceIndexStore(db)
  const get = store.get.bind(store)
  const release = deferred()
  const read = vi.spyOn(store, 'get').mockImplementation(async () => {
    await release.promise
    return undefined
  })
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  const stalled = tracer.startSpan('stalled', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  for (let i = 0; i < 50; i++)
    tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, stalled)).end()
  tracer.startSpan('overflow', { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } })
  await settle()
  expect(read).toHaveBeenCalledTimes(1)
  expect(recorder.info()).toEqual({ droppedCount: 48, lostSummaryCount: 1 })
  let flushed = false
  void recorder.forceFlush().then(() => {
    flushed = true
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(flushed).toBe(true)
  expect(await get(ready.spanContext().traceId)).toMatchObject({ active: true, revision: 1 })
  expect(await (await getTelemetryStore(db)).getSpans(stalled.spanContext().traceId)).toHaveLength(
    2,
  )
  expect(recorder.snapshot().summaries.map((summary) => summary.name)).toEqual(['ready'])
  let stopped = false
  void recorder.shutdown().then(() => {
    stopped = true
  })
  await settle()
  expect(stopped).toBe(true)
  expect(recorder.info().lostSummaryCount).toBe(2)
  release.resolve()
  await settle()
  expect(recorder.snapshot().summaries.map((summary) => summary.traceID)).toEqual([
    ready.spanContext().traceId,
  ])
})

test('persisted active child updates survive ready-summary cap pressure before hydration', async () => {
  const tracer = setup()
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  await settle()
  await recorder.forceFlush()
  await recorder.shutdown()
  const next = setup({ dirtySummaryLimit: 1, reportError: vi.fn() })
  const active = next.startSpan('another active', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  await settle()
  const store = await getTraceIndexStore(db)
  const get = store.get.bind(store)
  const release = deferred()
  vi.spyOn(store, 'get').mockImplementation(async (traceID) => {
    if (traceID === root.spanContext().traceId) await release.promise
    return get(traceID)
  })
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  next
    .startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, root))
    .setStatus({ code: SpanStatusCode.ERROR })
    .end()
  await settle()
  const pendingSnapshot = recorder.snapshot()
  const pendingInfo = recorder.info()
  release.resolve()
  expect(pendingSnapshot.summaries.map((summary) => summary.name)).toEqual(['another active'])
  expect(pendingInfo.lostSummaryCount).toBe(0)
  await settle()
  await recorder.forceFlush()
  expect(await get(root.spanContext().traceId)).toMatchObject({
    active: true,
    rootSpanID: root.spanContext().spanId,
    name: 'root',
    spanCount: 1,
    errorCount: 1,
    revision: 2,
  })
  active.end()
})

test('hydration coalesces a burst into one summary with all count and loss deltas', async () => {
  const tracer = setup({ queueLimit: 2, flushBatchSize: 10000, reportError: vi.fn() })
  const store = await getTraceIndexStore(db)
  const release = deferred()
  vi.spyOn(store, 'get').mockImplementation(async () => {
    await release.promise
    return undefined
  })
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  const root = tracer.startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  for (let i = 0; i < 50; i++)
    tracer
      .startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, root))
      .setStatus({ code: SpanStatusCode.ERROR })
      .end()
  await settle()
  expect(events.filter((event) => event.type === 'trace:summary')).toHaveLength(0)
  release.resolve()
  await settle()
  expect(events.filter((event) => event.type === 'trace:summary')).toHaveLength(1)
  expect(recorder.snapshot().summaries[0]).toMatchObject({
    active: true,
    spanCount: 50,
    errorCount: 50,
    droppedCount: 48,
    revision: 99,
  })
})

function logRecord(category = ['application']): LogRecord {
  return {
    timestamp: Date.now(),
    level: 'info',
    category,
    message: ['hello ', 'world'],
    rawMessage: 'hello {name}',
    properties: { name: 'world', nested: { value: 1 }, 'dev.mokei/logID': 'caller-id' },
  }
}

function withLogSpan(action: () => void) {
  const manager = new AsyncLocalStorageContextManager().enable()
  context.setGlobalContextManager(manager)
  const span = trace.wrapSpanContext({
    traceId: '12345678901234567890123456789012',
    spanId: '1234567890123456',
    traceFlags: 1,
  })
  try {
    context.with(trace.setSpan(context.active(), span), action)
  } finally {
    context.disable()
  }
}

test('traced log records get a logID, are queued and emitted as log events', async () => {
  const span = setup().startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  const manager = new AsyncLocalStorageContextManager().enable()
  context.setGlobalContextManager(manager)
  const record = logRecord()
  try {
    context.with(trace.setSpan(context.active(), span), () => recorder.sink(record))
  } finally {
    context.disable()
  }
  const log = recorder.snapshot().logs[0]
  expect(log).toMatchObject({
    traceID: span.spanContext().traceId,
    spanID: span.spanContext().spanId,
    timestamp: record.timestamp,
    level: 'info',
    category: ['application'],
    message: 'hello {name}',
    logID: expect.any(String),
    properties: { name: 'world', nested: { value: 1 } },
  })
  expect(log?.logID).not.toBe('caller-id')
  expect(log?.properties['dev.mokei/logID']).toBe(log?.logID)
  expect(events.filter((event) => event.type === 'log')).toEqual([{ type: 'log', data: log }])
  record.properties.nested = 'changed'
  expect(recorder.snapshot().logs[0]?.properties.nested).toEqual({ value: 1 })
  span.end()
  await settle()
  const transaction = vi.spyOn(db, 'withTransaction')
  await recorder.forceFlush()
  expect(transaction).toHaveBeenCalledOnce()
  const stored = await (await getLogStore(db)).getTraceLogs(span.spanContext().traceId)
  expect(stored[0]?.properties['dev.mokei/logID']).toBe(log?.logID)
  expect(await (await getTelemetryStore(db)).getSpans(span.spanContext().traceId)).toHaveLength(1)
  expect(recorder.snapshot().logs).toEqual([])
})

test('untraced records are ignored', () => {
  setup()
  recorder.sink(logRecord())
  expect(recorder.snapshot().logs).toEqual([])
  expect(events).toEqual([])
})

test('the hozon category and report categories are excluded', () => {
  setup({ reportCategories: [['test', 'report']] })
  withLogSpan(() => {
    recorder.sink(logRecord(['hozon', 'db']))
    recorder.sink(logRecord(['test', 'report', 'child']))
    recorder.sink(logRecord(['test', 'reporter']))
  })
  expect(recorder.snapshot().logs.map((log) => log.category)).toEqual([['test', 'reporter']])
})

test('logs share the bounded queue with spans and stop on shutdown', async () => {
  const span = setup({ queueLimit: 2, reportError: vi.fn() }).startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  await settle()
  span.end()
  withLogSpan(() => {
    recorder.sink(logRecord())
    recorder.sink(logRecord())
  })
  expect(recorder.snapshot().spans).toEqual([])
  expect(recorder.snapshot().logs).toHaveLength(2)
  expect(new Set(recorder.snapshot().logs.map((log) => log.logID)).size).toBe(2)
  expect(recorder.info().droppedCount).toBe(1)
  await recorder.shutdown()
  withLogSpan(() => recorder.sink(logRecord()))
  expect(recorder.snapshot().logs).toEqual([])
})

test('dropped logs count against a trace while its summary is hydrating', async () => {
  const span = setup({ queueLimit: 1, reportError: vi.fn() }).startSpan('root', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  const manager = new AsyncLocalStorageContextManager().enable()
  context.setGlobalContextManager(manager)
  try {
    context.with(trace.setSpan(context.active(), span), () => {
      recorder.sink(logRecord())
      recorder.sink(logRecord())
    })
  } finally {
    context.disable()
  }
  await settle()
  expect(recorder.info().droppedCount).toBe(1)
  expect(recorder.snapshot().summaries[0]?.droppedCount).toBe(1)
})

test('dropped logs hydrate persisted summaries after recorder restart', async () => {
  const span = setup().startSpan('root', {
    startTime: 1_700_000_000_000,
    attributes: { 'mokei.root': true, 'mokei.kind': 'flow' },
  })
  await settle()
  await recorder.forceFlush()
  await recorder.shutdown()
  setup({ queueLimit: 0, reportError: vi.fn() })
  const manager = new AsyncLocalStorageContextManager().enable()
  context.setGlobalContextManager(manager)
  try {
    context.with(trace.setSpan(context.active(), span), () => recorder.sink(logRecord()))
  } finally {
    context.disable()
  }
  await settle()
  await recorder.forceFlush()
  expect(await (await getTraceIndexStore(db)).get(span.spanContext().traceId)).toMatchObject({
    active: true,
    name: 'root',
    spanCount: 0,
    droppedCount: 1,
    revision: 2,
  })
})

test('unknown traces read the index once until a root starts', async () => {
  const tracer = setup()
  const store = await getTraceIndexStore(db)
  const read = vi.spyOn(store, 'get')
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  const parent = tracer.startSpan('unrooted')
  const parentContext = trace.setSpan(ROOT_CONTEXT, parent)
  parent.end()
  await settle()
  for (let i = 0; i < 3; i++) {
    tracer.startSpan('child', {}, parentContext).end()
    await settle()
  }
  expect(read).toHaveBeenCalledTimes(1)
  const root = tracer.startSpan(
    'root',
    { attributes: { 'mokei.root': true, 'mokei.kind': 'flow' } },
    parentContext,
  )
  await settle()
  expect(recorder.snapshot().summaries[0]?.active).toBe(true)
  expect(read).toHaveBeenCalledTimes(2)
  root.end()
})

test('child-only deltas count as lost when their trace cannot be verified', async () => {
  const reportError = vi.fn()
  const tracer = setup({ dirtySummaryLimit: 1, reportError, retryDelaysMs: [] })
  const store = await getTraceIndexStore(db)
  const gate = deferred()
  vi.spyOn(store, 'get').mockImplementation(async () => {
    await gate.promise
    throw new Error('read failure')
  })
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  tracer.startSpan('pending').end()
  tracer.startSpan('overflow').end()
  await settle()
  expect(recorder.info().lostSummaryCount).toBe(0)
  gate.resolve()
  await settle()
  expect(recorder.info().lostSummaryCount).toBe(2)
  expect(reportError).toHaveBeenCalledWith('Failed to load trace summary', expect.any(Error))
})

test('a child-only delta dropped at the limit counts only when its trace is indexed', async () => {
  const tracer = setup({ dirtySummaryLimit: 1, reportError: vi.fn() })
  const root = tracer.startSpan('root', { attributes: { 'mokei.root': true } })
  root.end()
  await recorder.forceFlush()
  await settle()
  const store = await getTraceIndexStore(db)
  const get = store.get.bind(store)
  const gate = deferred()
  vi.spyOn(store, 'get').mockImplementation(async (traceID) => {
    if (traceID === blocker.spanContext().traceId) await gate.promise
    return await get(traceID)
  })
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  const blocker = tracer.startSpan('blocker')
  blocker.end()
  await settle()
  tracer.startSpan('unrooted').end()
  tracer.startSpan('late child', {}, trace.setSpan(ROOT_CONTEXT, root)).end()
  await settle()
  expect(recorder.info().lostSummaryCount).toBe(1)
  gate.resolve()
  await settle()
  expect(recorder.info().lostSummaryCount).toBe(1)
})

test('live emission does not clone when no subscriber is listening', async () => {
  const tracer = setup({ hasListeners: () => false })
  const clone = vi.spyOn(globalThis, 'structuredClone')
  const root = tracer.startSpan('root', { attributes: { 'mokei.root': true } })
  await settle()
  root.end()
  expect(clone).not.toHaveBeenCalled()
})

test('live emission resumes when listeners join and stops when they leave', async () => {
  let listening = false
  const tracer = setup({ hasListeners: () => listening })
  const root = tracer.startSpan('root', { attributes: { 'mokei.root': true } })
  await settle()
  expect(events).toEqual([])
  listening = true
  const child = tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, root))
  child.end()
  expect(events.map((event) => event.type)).toEqual(['span:start', 'span:end', 'trace:summary'])
  listening = false
  root.end()
  expect(events).toHaveLength(3)
})

test('unknown trace cache evicts the oldest entry after 1000 misses', async () => {
  const tracer = setup({ flushBatchSize: 2000, queueLimit: 2000 })
  const store = await getTraceIndexStore(db)
  const read = vi.spyOn(store, 'get')
  const getStore = db.getStore.bind(db)
  vi.spyOn(db, 'getStore').mockImplementation(async (name) =>
    name === 'trace-index' ? store : getStore(name),
  )
  const oldest = tracer.startSpan('oldest')
  oldest.end()
  await settle()
  for (let i = 0; i < 1000; i++) {
    tracer.startSpan('unknown').end()
    await settle()
  }
  tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, oldest)).end()
  await settle()
  expect(read).toHaveBeenCalledTimes(1002)
})

test.each([false, true])(
  'resume preserves identity and merges attributes (persisted: %s)',
  async (persisted) => {
    const tracer = setup()
    const root = tracer.startSpan('invoke_workflow', {
      attributes: {
        'mokei.root': true,
        'mokei.kind': 'flow',
        'mokei.flow.id': 'original-flow',
        'mokei.run.label': 'Original label',
      },
    })
    root.end()
    await settle()
    if (persisted) await recorder.forceFlush()
    const resume = tracer.startSpan(
      'invoke_workflow',
      {
        attributes: {
          'mokei.root': true,
          'mokei.kind': 'step',
          'mokei.run.label': 'Updated label',
        },
      },
      trace.setSpan(ROOT_CONTEXT, root),
    )
    await settle()
    expect(recorder.snapshot().summaries[0]).toMatchObject({
      name: 'invoke_workflow',
      kind: 'flow',
      active: true,
      attributes: { 'mokei.flow.id': 'original-flow', label: 'Updated label' },
    })
    resume.end()
    await recorder.forceFlush()
    expect(await (await getTraceIndexStore(db)).get(root.spanContext().traceId)).toMatchObject({
      name: 'invoke_workflow',
      kind: 'flow',
      active: false,
      attributes: { 'mokei.flow.id': 'original-flow', label: 'Updated label' },
    })
  },
)

test('attributes set on an open root after start reach its summary and snapshot', async () => {
  const tracer = setup()
  const root = tracer.startSpan('mcp.context', {
    attributes: { 'mokei.root': true, 'mokei.kind': 'context', 'mokei.context.id': 'ctx' },
  })
  await settle()
  const traceID = root.spanContext().traceId
  root.setAttribute('mokei.server.name', 'files')
  await recorder.forceFlush()
  await settle()
  const summaries = events.flatMap((event) =>
    event.type === 'trace:summary' && event.data.traceID === traceID ? [event.data] : [],
  )
  expect(summaries.at(-1)?.attributes).toEqual({
    'mokei.context.id': 'ctx',
    'mokei.server.name': 'files',
  })
  expect(recorder.snapshot(traceID).open[0]?.attributes['mokei.server.name']).toBe('files')
  const emitted = summaries.length
  await recorder.forceFlush()
  await settle()
  expect(
    events.filter((event) => event.type === 'trace:summary' && event.data.traceID === traceID),
  ).toHaveLength(emitted)
  root.end()
})

function logError(record: Partial<LogRecord>): string {
  const span = provider.getTracer('recorder-test').startSpan('root', {
    attributes: { 'mokei.root': true },
  })
  context.with(trace.setSpan(ROOT_CONTEXT, span), () => {
    recorder.sink({
      category: ['mokei', 'session'],
      level: 'warning',
      message: ['failed'],
      rawMessage: 'failed',
      properties: {},
      timestamp: 1,
      ...record,
    })
  })
  span.end()
  return span.spanContext().traceId
}

describe('logged errors follow the payload capture setting', () => {
  const manager = new AsyncLocalStorageContextManager()
  const createError = () => {
    return Object.assign(new TypeError('failed'), {
      details: { city: 'Paris', token: 'abc' },
    })
  }

  beforeEach(() => {
    vi.stubEnv('OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT', undefined)
    context.setGlobalContextManager(manager.enable())
  })

  afterEach(() => {
    context.disable()
    vi.unstubAllEnvs()
  })

  async function recordedLogs(traceID: string) {
    const [emitted] = events.flatMap((event) => (event.type === 'log' ? [event.data] : []))
    await recorder.forceFlush()
    const [stored] = await (await getLogStore(db)).getTraceLogs(traceID)
    return [emitted, stored]
  }

  test.each([undefined, 'off', 'never'] as const)(
    'payloads %s records only the error name',
    async (payloads) => {
      setup({ payloads, flushIntervalMs: 60000 })
      const error = createError()
      const traceID = logError({
        properties: { error, nested: { errors: [error] }, name: 'context:added' },
      })

      for (const log of await recordedLogs(traceID)) {
        expect(log?.properties).toMatchObject({
          error: { name: 'TypeError' },
          nested: { errors: [{ name: 'TypeError' }] },
          name: 'context:added',
        })
        expect(JSON.stringify(log)).not.toContain('Paris')
      }
    },
  )

  test('payloads on records the error properties with redacted keys', async () => {
    setup({ payloads: 'on', flushIntervalMs: 60000 })
    const traceID = logError({ properties: { error: createError() } })

    for (const log of await recordedLogs(traceID)) {
      expect(log?.properties?.error).toEqual({
        name: 'TypeError',
        details: { city: 'Paris', token: '[redacted]' },
      })
    }
  })

  test('a payload cap limits the recorded error properties', async () => {
    setup({ payloads: 10, flushIntervalMs: 60000 })
    const traceID = logError({ properties: { error: createError() } })

    for (const log of await recordedLogs(traceID)) {
      expect(log?.properties?.error).toEqual({
        name: 'TypeError',
        payload: '{"details"',
        truncated: true,
      })
    }
  })

  test('an error in a template message follows the setting', async () => {
    setup({ payloads: 'never', flushIntervalMs: 60000 })
    const traceID = logError({
      message: ['failed: ', createError(), ''],
      rawMessage: Object.assign(['failed: ', ''], { raw: ['failed: ', ''] }),
    })

    for (const log of await recordedLogs(traceID)) {
      expect(JSON.stringify(log)).toContain('TypeError')
      expect(JSON.stringify(log)).not.toContain('Paris')
    }
  })

  test('a log whose properties refer to themselves is still recorded', async () => {
    setup({ payloads: 'never', flushIntervalMs: 60000 })
    const state: Record<string, unknown> = { error: createError() }
    state.self = state
    const traceID = logError({ properties: { state } })

    for (const log of await recordedLogs(traceID)) {
      expect(log?.properties?.state).toEqual({
        error: { name: 'TypeError' },
        self: '[circular]',
      })
    }
  })
})
