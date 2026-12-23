import { RequestError } from '@enkaku/client'
import type {
  HostEvent,
  OpenSpan,
  StoredSpan,
  TraceLog,
  TraceSummary,
  TracesGetResult,
  TracesListParams,
  TracesListResult,
  TracesLogsResult,
} from '@mokei/host-protocol'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, test, vi } from 'vitest'

import { type HostConnection, HostConnectionContext } from '../src/host/HostConnectionProvider.js'
import { useTrace } from '../src/traces/useTrace.js'
import { MAX_LIVE_TRACES, pruneSummaries, useTraceList } from '../src/traces/useTraceList.js'
import { clientFixture } from './host-connection-fixture.js'

export type DeferredRequestMetadata = { type: 'request'; procedure: string }

const summary: TraceSummary = {
  traceID: 'trace-a',
  rootSpanID: 'root-a',
  kind: 'flow',
  name: 'Example',
  active: true,
  outcome: null,
  startTime: 100,
  attributes: {},
  spanCount: 0,
  errorCount: 0,
  droppedCount: 0,
  revision: 1,
}
const open: OpenSpan = {
  traceID: summary.traceID,
  spanID: summary.rootSpanID,
  name: 'invoke_workflow',
  kind: 0,
  startTime: 100,
  attributes: {},
  links: [],
}
const ended: StoredSpan = { ...open, endTime: 200, status: { code: 1 }, events: [] }
const log: TraceLog = {
  logID: 'log-a',
  traceID: summary.traceID,
  spanID: open.spanID,
  timestamp: 150,
  level: 'info',
  category: ['mokei'],
  message: 'Hello',
  properties: {},
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function setup() {
  const fixture = clientFixture()
  const listeners = new Set<(event: HostEvent, epoch: number) => void>()
  const subscribe = vi.fn<HostConnection['subscribe']>((types, listener) => {
    const dispatch = (event: HostEvent, epoch: number) => {
      if (types.includes(event.type as never)) listener(event as never, epoch)
    }
    listeners.add(dispatch)
    return () => {
      listeners.delete(dispatch)
    }
  })
  let connection: HostConnection = {
    client: fixture.client,
    epoch: 0,
    connected: true,
    restarted: false,
    subscribe,
    info: undefined,
  }
  return {
    fixture,
    subscribe,
    wrapper: ({ children }: { children: ReactNode }) => (
      <HostConnectionContext value={connection}>{children}</HostConnectionContext>
    ),
    epoch: (epoch: number) => {
      connection = { ...connection, epoch }
    },
    emit: (event: HostEvent, epoch = connection.epoch) =>
      act(() => {
        for (const listener of listeners) listener(event, epoch)
      }),
  }
}
const meta = { eventID: 'event-a', time: 150 }
const snapshot: TracesGetResult = { summary, spans: [open], logs: [], logsTruncated: false }

test('initial list failures expose an error and retry reconciles buffered summaries', async () => {
  const env = setup()
  const initial = deferred<TracesListResult>()
  const retry = deferred<TracesListResult>()
  const error = new Error('List unavailable')
  env.fixture.request
    .mockReturnValueOnce(initial.promise as never)
    .mockReturnValueOnce(retry.promise as never)
  const hook = renderHook(() => useTraceList({ kind: 'flow' }), { wrapper: env.wrapper })
  env.emit({ type: 'trace:summary', meta, data: { ...summary, revision: 2 } })
  await act(async () => initial.reject(error))
  expect(hook.result.current.error).toBe(error)
  expect(hook.result.current.loading).toBe(false)
  act(() => {
    hook.result.current.retry()
    hook.result.current.retry()
  })
  expect(hook.result.current.loading).toBe(true)
  expect(hook.result.current.error).toBeUndefined()
  expect(env.fixture.request).toHaveBeenCalledTimes(2)
  expect(env.fixture.request).toHaveBeenLastCalledWith('traces.list', {
    param: { kind: 'flow', limit: 50 },
  })
  env.emit({ type: 'trace:summary', meta, data: { ...summary, revision: 3 } })
  await act(async () => retry.resolve({ traces: [summary] }))
  expect(hook.result.current.traces).toEqual([{ ...summary, revision: 3 }])
  expect(hook.result.current.loading).toBe(false)
  expect(hook.result.current.error).toBeUndefined()
})

test('list retry repeats the failed page and preserves previously loaded summaries', async () => {
  const env = setup()
  env.fixture.request
    .mockResolvedValueOnce({ traces: [summary], cursor: 'next' } as never)
    .mockRejectedValueOnce('Page unavailable')
    .mockResolvedValueOnce({ traces: [{ ...summary, traceID: 'trace-b' }] } as never)
  const hook = renderHook(() => useTraceList({}), { wrapper: env.wrapper })
  await act(async () => {})
  await act(async () => hook.result.current.loadMore())
  expect(hook.result.current.error).toBeInstanceOf(Error)
  expect(hook.result.current.error?.message).toBe('Page unavailable')
  expect(hook.result.current.traces).toEqual([summary])
  await act(async () => hook.result.current.retry())
  expect(env.fixture.request).toHaveBeenLastCalledWith('traces.list', {
    param: { limit: 50, cursor: 'next' },
  })
  expect(hook.result.current.traces.map((trace) => trace.traceID)).toEqual(['trace-a', 'trace-b'])
  expect(hook.result.current.error).toBeUndefined()
  act(() => hook.result.current.retry())
  expect(env.fixture.request).toHaveBeenCalledTimes(3)
})

test('pruning drops the oldest inactive summaries and keeps active ones', () => {
  const entries = [
    { ...summary, traceID: 'old-active', startTime: 1, active: true },
    { ...summary, traceID: 'old', startTime: 2, active: false },
    { ...summary, traceID: 'new', startTime: 3, active: false },
  ]
  const current = new Map(entries.map((entry) => [entry.traceID, entry]))
  expect(pruneSummaries(current, 3)).toEqual({ summaries: current, pruned: false })
  const { summaries, pruned } = pruneSummaries(current, 2)
  expect(pruned).toBe(true)
  expect([...summaries.keys()]).toEqual(['old-active', 'new'])
})

test('live summaries are capped and paging resumes from the oldest kept trace', async () => {
  const env = setup()
  env.fixture.request.mockResolvedValue({ traces: [] } as never)
  const hook = renderHook(() => useTraceList({}), { wrapper: env.wrapper })
  await act(async () => {})
  expect(hook.result.current.hasMore).toBe(false)
  act(() => {
    for (let index = 0; index <= MAX_LIVE_TRACES; index++) {
      env.emit({
        type: 'trace:summary',
        meta,
        data: { ...summary, traceID: `trace-${index}`, active: false, startTime: 1000 + index },
      })
    }
  })
  expect(hook.result.current.traces).toHaveLength(MAX_LIVE_TRACES)
  expect(hook.result.current.traces.at(-1)?.traceID).toBe('trace-1')
  expect(hook.result.current.hasMore).toBe(true)
  await act(async () => hook.result.current.loadMore())
  expect(env.fixture.request).toHaveBeenLastCalledWith('traces.list', {
    param: { until: 1001, limit: 50 },
  })
})

test('selected trace failures expose an error and retry merges the snapshot with live events', async () => {
  const env = setup()
  const initial = deferred<TracesGetResult>()
  const retry = deferred<TracesGetResult>()
  const error = new Error('Snapshot unavailable')
  env.fixture.request
    .mockReturnValueOnce(initial.promise as never)
    .mockReturnValueOnce(retry.promise as never)
  const hook = renderHook(() => useTrace(summary.traceID), { wrapper: env.wrapper })
  env.emit({ type: 'span:end', meta, data: ended })
  await act(async () => initial.reject(error))
  expect(hook.result.current.error).toBe(error)
  expect(hook.result.current.loading).toBe(false)
  expect(hook.result.current.notFound).toBe(false)
  expect(hook.result.current.state?.summary).toBeUndefined()
  act(() => {
    hook.result.current.retry()
    hook.result.current.retry()
  })
  expect(hook.result.current.loading).toBe(true)
  expect(hook.result.current.error).toBeUndefined()
  expect(env.fixture.request).toHaveBeenCalledTimes(2)
  expect(env.fixture.request).toHaveBeenLastCalledWith('traces.get', {
    param: { traceID: summary.traceID },
  })
  env.emit({ type: 'log', meta, data: log })
  env.emit({ type: 'trace:summary', meta, data: { ...summary, revision: 2 } })
  await act(async () => retry.resolve(snapshot))
  expect(hook.result.current.state?.summary?.revision).toBe(2)
  expect(hook.result.current.state?.spans.get(open.spanID)).toEqual(ended)
  expect(hook.result.current.state?.logs.get(log.logID)).toEqual(log)
  expect(hook.result.current.loading).toBe(false)
  expect(hook.result.current.error).toBeUndefined()
})

test('selected trace errors without events reset on selection change and stale retries are ignored', async () => {
  const env = setup()
  const retry = deferred<TracesGetResult>()
  const fresh = deferred<TracesGetResult>()
  const error = new Error('Snapshot unavailable')
  env.fixture.request
    .mockRejectedValueOnce(error)
    .mockReturnValueOnce(retry.promise as never)
    .mockReturnValueOnce(fresh.promise as never)
  const hook = renderHook(({ traceID }) => useTrace(traceID), {
    initialProps: { traceID: summary.traceID },
    wrapper: env.wrapper,
  })
  await act(async () => {})
  expect(hook.result.current.error).toBe(error)
  expect(hook.result.current.state).toBeUndefined()
  expect(hook.result.current.loading).toBe(false)
  expect(hook.result.current.notFound).toBe(false)
  act(() => hook.result.current.retry())
  hook.rerender({ traceID: 'trace-b' })
  expect(hook.result.current.error).toBeUndefined()
  await act(async () => retry.reject(error))
  expect(hook.result.current.error).toBeUndefined()
  expect(hook.result.current.loading).toBe(true)
  await act(async () =>
    fresh.resolve({ ...snapshot, summary: { ...summary, traceID: 'trace-b' }, spans: [] }),
  )
  expect(hook.result.current.state?.summary?.traceID).toBe('trace-b')
})

test('list events received before the query resolves are applied after it', async () => {
  const env = setup()
  const read = deferred<TracesListResult>()
  env.fixture.request.mockReturnValue(read.promise as never)
  const hook = renderHook(() => useTraceList({}), { wrapper: env.wrapper })
  expect(env.subscribe.mock.invocationCallOrder[0]).toBeLessThan(
    env.fixture.request.mock.invocationCallOrder[0],
  )
  env.emit({ type: 'trace:summary', meta, data: { ...summary, revision: 2 } })
  expect(hook.result.current.traces).toEqual([])
  await act(async () => read.resolve({ traces: [summary] }))
  expect(hook.result.current.traces[0].revision).toBe(2)
  expect(hook.result.current.loading).toBe(false)
})

test('a query result from a previous epoch is ignored', async () => {
  const env = setup()
  const old = deferred<TracesListResult>()
  const fresh = deferred<TracesListResult>()
  env.fixture.request
    .mockReturnValueOnce(old.promise as never)
    .mockReturnValueOnce(fresh.promise as never)
  const hook = renderHook(() => useTraceList({}), { wrapper: env.wrapper })
  env.epoch(1)
  hook.rerender()
  await act(async () => old.resolve({ traces: [summary] }))
  expect(hook.result.current.traces).toEqual([])
  env.emit({ type: 'trace:summary', meta, data: { ...summary, revision: 100 } }, 0)
  await act(async () => fresh.resolve({ traces: [] }))
  expect(hook.result.current.traces).toEqual([])
})

test('epoch change clears summaries even if old revisions were higher', async () => {
  const env = setup()
  const fresh = deferred<TracesListResult>()
  env.fixture.request
    .mockResolvedValueOnce({ traces: [{ ...summary, revision: 100 }] } as never)
    .mockReturnValueOnce(fresh.promise as never)
  const hook = renderHook(() => useTraceList({}), { wrapper: env.wrapper })
  await act(async () => {})
  expect(hook.result.current.traces[0].revision).toBe(100)
  env.epoch(1)
  hook.rerender()
  expect(hook.result.current.traces).toEqual([])
  await act(async () => fresh.resolve({ traces: [summary] }))
  expect(hook.result.current.traces[0].revision).toBe(1)
})

test('list pages with 50, sorts active first, and filters live summaries after updates', async () => {
  const env = setup()
  env.fixture.request
    .mockResolvedValueOnce({ traces: [{ ...summary, active: false }], cursor: 'next' } as never)
    .mockResolvedValueOnce({ traces: [{ ...summary, traceID: 'trace-b', startTime: 50 }] } as never)
  const hook = renderHook(() => useTraceList({ kind: 'flow', name: 'Exam' }), {
    wrapper: env.wrapper,
  })
  await act(async () => {})
  await act(async () => hook.result.current.loadMore())
  expect(env.fixture.request).toHaveBeenLastCalledWith('traces.list', {
    param: { kind: 'flow', name: 'Exam', limit: 50, cursor: 'next' },
  })
  expect(hook.result.current.traces.map((trace) => trace.traceID)).toEqual([
    'trace-b',
    summary.traceID,
  ])
  env.emit({ type: 'trace:summary', meta, data: { ...summary, revision: 2, kind: 'context' } })
  expect(hook.result.current.traces.map((trace) => trace.traceID)).toEqual(['trace-b'])
})

test('selected trace buffers matching events and merges them after the snapshot', async () => {
  const env = setup()
  const read = deferred<TracesGetResult>()
  env.fixture.request.mockReturnValue(read.promise as never)
  const hook = renderHook(() => useTrace(summary.traceID), { wrapper: env.wrapper })
  env.emit({ type: 'span:end', meta, data: ended })
  env.emit({ type: 'log', meta, data: log })
  env.emit({ type: 'span:start', meta, data: { ...open, traceID: 'other', spanID: 'other' } })
  await act(async () => read.resolve(snapshot))
  expect([...(hook.result.current.state?.spans.values() ?? [])]).toEqual([ended])
  expect([...(hook.result.current.state?.logs.values() ?? [])]).toEqual([log])
})

test('selection change discards the previous trace and ignores its pending query', async () => {
  const env = setup()
  const old = deferred<TracesGetResult>()
  const fresh = deferred<TracesGetResult>()
  env.fixture.request
    .mockReturnValueOnce(old.promise as never)
    .mockReturnValueOnce(fresh.promise as never)
  const hook = renderHook(({ traceID }) => useTrace(traceID), {
    initialProps: { traceID: summary.traceID },
    wrapper: env.wrapper,
  })
  env.emit({ type: 'span:end', meta, data: ended })
  hook.rerender({ traceID: 'trace-b' })
  await act(async () => old.resolve(snapshot))
  expect(hook.result.current.state).toBeUndefined()
  await act(async () =>
    fresh.resolve({ ...snapshot, summary: { ...summary, traceID: 'trace-b' }, spans: [] }),
  )
  expect(hook.result.current.state?.spans.size).toBe(0)
})

test('selected trace resets on epoch change and rejects stale snapshots and events', async () => {
  const env = setup()
  const old = deferred<TracesGetResult>()
  const fresh = deferred<TracesGetResult>()
  env.fixture.request
    .mockReturnValueOnce(old.promise as never)
    .mockReturnValueOnce(fresh.promise as never)
  const hook = renderHook(() => useTrace(summary.traceID), { wrapper: env.wrapper })
  env.epoch(1)
  hook.rerender()
  await act(async () => old.resolve(snapshot))
  env.emit({ type: 'span:end', meta, data: ended }, 0)
  expect(hook.result.current.state).toBeUndefined()
  await act(async () => fresh.resolve({ ...snapshot, spans: [] }))
  expect(hook.result.current.state?.spans.size).toBe(0)
})

test('undefined selection does not query and missing traces set notFound', async () => {
  const env = setup()
  const hook = renderHook(({ traceID }) => useTrace(traceID), {
    initialProps: { traceID: undefined as string | undefined },
    wrapper: env.wrapper,
  })
  expect(env.fixture.request).not.toHaveBeenCalled()
  expect(hook.result.current.loading).toBe(false)
  env.fixture.request.mockRejectedValueOnce(
    RequestError.fromPayload({
      typ: 'error',
      rid: 'trace',
      code: 'MK05',
      msg: 'Trace not found: missing',
      data: { reason: 'TRACE_NOT_FOUND' },
    }),
  )
  hook.rerender({ traceID: 'missing' })
  await act(async () => {})
  expect(hook.result.current.notFound).toBe(true)
})

test('a foreign TRACE_NOT_FOUND remains a trace query failure', async () => {
  const env = setup()
  const error = RequestError.fromPayload({
    typ: 'error',
    rid: 'trace',
    code: 'KB05',
    msg: 'Trace not found: missing',
    data: { reason: 'TRACE_NOT_FOUND' },
  })
  env.fixture.request.mockRejectedValueOnce(error)
  const hook = renderHook(() => useTrace('missing'), { wrapper: env.wrapper })
  await act(async () => {})
  expect(hook.result.current.notFound).toBe(false)
  expect(hook.result.current.error).toBe(error)
})

test('events delivered as a selected-trace query settles are not lost', async () => {
  const env = setup()
  const read = deferred<TracesGetResult>()
  env.fixture.request.mockReturnValue(read.promise as never)
  const hook = renderHook(() => useTrace(summary.traceID), { wrapper: env.wrapper })
  void read.promise.then(() => env.emit({ type: 'log', meta, data: log }))
  await act(async () => read.resolve(snapshot))
  expect(hook.result.current.state?.logs.get(log.logID)).toEqual(log)
})

test('changing a loaded selection clears spans, logs, summary and truncation', async () => {
  const env = setup()
  const fresh = deferred<TracesGetResult>()
  env.fixture.request
    .mockResolvedValueOnce({
      ...snapshot,
      spans: [ended],
      logs: [log],
      logsTruncated: true,
    } as never)
    .mockReturnValueOnce(fresh.promise as never)
  const hook = renderHook(({ traceID }) => useTrace(traceID), {
    initialProps: { traceID: summary.traceID },
    wrapper: env.wrapper,
  })
  await act(async () => {})
  expect(hook.result.current.state?.logsTruncated).toBe(true)
  hook.rerender({ traceID: 'trace-b' })
  expect(hook.result.current.state).toBeUndefined()
  expect(hook.result.current.loading).toBe(true)
  await act(async () =>
    fresh.resolve({ ...snapshot, summary: { ...summary, traceID: 'trace-b' }, spans: [] }),
  )
  expect(hook.result.current.state?.logs.size).toBe(0)
  expect(hook.result.current.state?.logsTruncated).toBe(false)
})

test('list buffers page updates, prevents concurrent paging and stops at the last page', async () => {
  const env = setup()
  const page = deferred<TracesListResult>()
  env.fixture.request
    .mockResolvedValueOnce({ traces: [summary], cursor: 'next' } as never)
    .mockReturnValueOnce(page.promise as never)
  const hook = renderHook(() => useTraceList({}), { wrapper: env.wrapper })
  await act(async () => {})
  act(() => {
    hook.result.current.loadMore()
    hook.result.current.loadMore()
  })
  expect(env.fixture.request).toHaveBeenCalledTimes(2)
  env.emit({ type: 'trace:summary', meta, data: { ...summary, revision: 5 } })
  await act(async () => page.resolve({ traces: [{ ...summary, revision: 3 }] }))
  expect(hook.result.current.traces[0].revision).toBe(5)
  act(() => hook.result.current.loadMore())
  expect(env.fixture.request).toHaveBeenCalledTimes(2)
})

test('filter changes reset the list and reject the previous pending query', async () => {
  const env = setup()
  const old = deferred<TracesListResult>()
  env.fixture.request
    .mockReturnValueOnce(old.promise as never)
    .mockResolvedValueOnce({ traces: [] } as never)
  const hook = renderHook(({ kind }) => useTraceList({ kind }), {
    initialProps: { kind: 'flow' as TraceSummary['kind'] },
    wrapper: env.wrapper,
  })
  hook.rerender({ kind: 'context' })
  await act(async () => old.resolve({ traces: [summary] }))
  expect(hook.result.current.traces).toEqual([])
  env.emit({ type: 'trace:summary', meta, data: { ...summary, kind: 'context' } })
  expect(hook.result.current.traces[0].kind).toBe('context')
})

test('list exposes whether a cursor remains and resets paging on epoch change', async () => {
  const env = setup()
  const fresh = deferred<TracesListResult>()
  const restarted = deferred<TracesListResult>()
  env.fixture.request
    .mockResolvedValueOnce({ traces: [summary], cursor: 'next' } as never)
    .mockResolvedValueOnce({ traces: [] } as never)
    .mockReturnValueOnce(fresh.promise as never)
    .mockReturnValueOnce(restarted.promise as never)
  const hook = renderHook(() => useTraceList({}), { wrapper: env.wrapper })
  expect(hook.result.current.hasMore).toBe(false)
  await act(async () => {})
  expect(hook.result.current.hasMore).toBe(true)
  await act(async () => hook.result.current.loadMore())
  expect(hook.result.current.hasMore).toBe(false)
  env.epoch(1)
  hook.rerender()
  expect(hook.result.current.hasMore).toBe(false)
  await act(async () => fresh.resolve({ traces: [], cursor: 'fresh' }))
  expect(hook.result.current.hasMore).toBe(true)
  env.epoch(2)
  hook.rerender()
  expect(hook.result.current.hasMore).toBe(false)
  await act(async () => restarted.resolve({ traces: [] }))
  expect(hook.result.current.hasMore).toBe(false)
})

test.each(['INVOKE_WORKFLOW', 'éCLAIR', '100%_done!', 'REVIEW-flow'])(
  'list filters stored and live summaries by name, label and flow ID: %s',
  async (name) => {
    const env = setup()
    const named = {
      ...summary,
      name: 'invoke_workflow',
      attributes: { label: 'Éclair 100%_done!', 'mokei.flow.id': 'Review-Flow' },
    }
    env.fixture.request.mockResolvedValueOnce({ traces: [named] } as never)
    const hook = renderHook(() => useTraceList({ name }), { wrapper: env.wrapper })
    await act(async () => {})
    expect(hook.result.current.traces).toEqual([named])
    env.emit({ type: 'trace:summary', meta, data: { ...named, traceID: 'live' } })
    expect(hook.result.current.traces.map((trace) => trace.traceID)).toEqual(['trace-a', 'live'])
    env.emit({
      type: 'trace:summary',
      meta,
      data: { ...named, traceID: 'live', revision: 2, name: 'other', attributes: {} },
    })
    expect(hook.result.current.traces).toEqual([named])
  },
)

test.each([
  { filter: { active: false }, matching: { active: false }, outside: { active: true } },
  { filter: { outcome: null }, matching: { outcome: null }, outside: { outcome: 'ok' } },
  { filter: { since: 100 }, matching: { startTime: 100 }, outside: { startTime: 99 } },
  { filter: { until: 100 }, matching: { startTime: 100 }, outside: { startTime: 101 } },
] satisfies Array<{
  filter: Partial<TracesListParams>
  matching: Partial<TraceSummary>
  outside: Partial<TraceSummary>
}>)(
  'list applies filter $filter to snapshots and live updates',
  async ({ filter, matching, outside }) => {
    const env = setup()
    const included = { ...summary, ...matching }
    const excluded = { ...summary, ...outside, traceID: 'outside' }
    env.fixture.request.mockResolvedValueOnce({ traces: [included, excluded] } as never)
    const hook = renderHook(() => useTraceList(filter), { wrapper: env.wrapper })
    await act(async () => {})
    expect(hook.result.current.traces).toEqual([included])
    env.emit({ type: 'trace:summary', meta, data: { ...included, traceID: 'live' } })
    env.emit({ type: 'trace:summary', meta, data: { ...excluded, traceID: 'excluded-live' } })
    expect(hook.result.current.traces.map((trace) => trace.traceID).sort()).toEqual([
      'live',
      'trace-a',
    ])
    env.emit({ type: 'trace:summary', meta, data: { ...included, ...outside, revision: 2 } })
    expect(hook.result.current.traces.map((trace) => trace.traceID)).toEqual(['live'])
  },
)

test('spans from other traces that call into the selected trace become live calls', async () => {
  const env = setup()
  env.fixture.request.mockResolvedValue(snapshot as never)
  const hook = renderHook(() => useTrace(summary.traceID), { wrapper: env.wrapper })
  await act(async () => {})
  const call: OpenSpan = {
    ...open,
    traceID: 'flow-trace',
    spanID: 'call-1',
    name: 'tools/call read',
    startTime: 120,
    attributes: { 'mokei.context.trace_id': summary.traceID },
  }
  env.emit({ type: 'span:start', meta, data: call })
  expect([...(hook.result.current.state?.calls.values() ?? [])]).toEqual([
    {
      traceID: 'flow-trace',
      spanID: 'call-1',
      name: 'tools/call read',
      startTime: 120,
      outcome: null,
    },
  ])
  env.emit({
    type: 'span:end',
    meta,
    data: { ...call, endTime: 130, status: { code: 1 }, events: [] },
  })
  expect(hook.result.current.state?.calls.get('call-1')).toMatchObject({
    endTime: 130,
    outcome: 'ok',
  })
  const before = hook.result.current.state
  env.emit({ type: 'span:start', meta, data: { ...open, traceID: 'other', spanID: 'x' } })
  expect(hook.result.current.state).toBe(before)
})

test('loadOlderLogs pages back from the oldest log held, then follows the cursor', async () => {
  const env = setup()
  const older: TraceLog = { ...log, logID: 'log-old', timestamp: 120, message: 'Older' }
  const oldest: TraceLog = { ...log, logID: 'log-oldest', timestamp: 110, message: 'Oldest' }
  env.fixture.request.mockImplementation(((procedure: string, options: { param: unknown }) => {
    if (procedure === 'traces.get')
      return Promise.resolve({ ...snapshot, logs: [log], logsTruncated: true })
    const param = options.param as { before?: number; cursor?: string }
    if (param.cursor == null) return Promise.resolve({ logs: [older], cursor: 'next' })
    return Promise.resolve({ logs: [oldest] })
  }) as never)
  const hook = renderHook(() => useTrace(summary.traceID), { wrapper: env.wrapper })
  await act(async () => {})
  expect(hook.result.current.state?.logsTruncated).toBe(true)
  await act(async () => hook.result.current.loadOlderLogs())
  await act(async () => {})
  expect(env.fixture.request).toHaveBeenCalledWith('traces.logs', {
    param: { traceID: summary.traceID, limit: 500, before: 150 },
  })
  expect(hook.result.current.state?.logsTruncated).toBe(true)
  await act(async () => hook.result.current.loadOlderLogs())
  await act(async () => {})
  expect(env.fixture.request).toHaveBeenCalledWith('traces.logs', {
    param: { traceID: summary.traceID, limit: 500, cursor: 'next' },
  })
  expect(hook.result.current.state?.logsTruncated).toBe(false)
  expect([...(hook.result.current.state?.logs.keys() ?? [])].sort()).toEqual([
    'log-a',
    'log-old',
    'log-oldest',
  ])
})

test('older-log failures retain snapshot loading and a later snapshot retains the error', async () => {
  const env = setup()
  const retry = deferred<TracesGetResult>()
  const older = deferred<TracesLogsResult>()
  const request = vi.spyOn(env.fixture.client, 'request')
  const abort = new AbortController()
  const snapshotMeta: DeferredRequestMetadata = { type: 'request', procedure: 'traces.get' }
  const logsMeta: DeferredRequestMetadata = { type: 'request', procedure: 'traces.logs' }
  const options = { signal: abort.signal, abort: () => abort.abort() }
  request
    .mockResolvedValueOnce(snapshot)
    .mockReturnValueOnce(
      Object.assign(retry.promise, snapshotMeta, options, { id: 'retry-snapshot' }),
    )
    .mockReturnValueOnce(Object.assign(older.promise, logsMeta, options, { id: 'older-logs' }))
  const hook = renderHook(() => useTrace(summary.traceID), { wrapper: env.wrapper })
  await act(async () => {})
  act(() => {
    hook.result.current.retry()
    hook.result.current.loadOlderLogs()
  })
  expect(hook.result.current.loading).toBe(true)
  expect(hook.result.current.loadingLogs).toBe(true)
  const error = new Error('Older logs unavailable')
  await act(async () => older.reject(error))
  expect(hook.result.current.loading).toBe(true)
  expect(hook.result.current.loadingLogs).toBe(false)
  expect(hook.result.current.error).toBe(error)
  await act(async () => retry.resolve(snapshot))
  expect(hook.result.current.loading).toBe(false)
  expect(hook.result.current.error).toBe(error)
  expect(hook.result.current.state?.summary).toEqual(summary)
})
