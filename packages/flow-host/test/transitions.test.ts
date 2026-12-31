import { describe, expect, test } from 'vitest'

import { createMemoryRunStore, RunStoreConflictError } from '../src/run-store.js'
import { createRunQueue, transition } from '../src/transitions.js'
import type { RunRecord } from '../src/types.js'

function record(): RunRecord {
  return {
    runID: 'one',
    label: 'one',
    state: 'working',
    createdAt: 1,
    updatedAt: 1,
    plan: { tools: [] },
    revision: 0,
    request: { toolName: 'run_flow', arguments: {} },
  }
}

describe('transitions', () => {
  test('does not change terminal records', async () => {
    const store = createMemoryRunStore()
    await store.create({ ...record(), state: 'completed' })
    const result = await transition({ store, runID: 'one', compute: () => ({ state: 'failed' }) })
    expect(result.changed).toBe(false)
    expect(result.record.state).toBe('completed')
  })

  test('recomputes after concurrent compare-and-set conflicts', async () => {
    const store = createMemoryRunStore()
    await store.create(record())
    await Promise.all([
      transition({
        store,
        runID: 'one',
        compute: (item) => ({ plan: { tools: [...item.plan.tools, 'a'] } }),
        now: () => 2,
      }),
      transition({
        store,
        runID: 'one',
        compute: (item) => ({ plan: { tools: [...item.plan.tools, 'b'] } }),
        now: () => 2,
      }),
    ])
    expect((await store.get('one'))?.plan.tools).toEqual(['a', 'b'])
  })

  test('rethrows after five attempts', async () => {
    const store = createMemoryRunStore()
    await store.create(record())
    const conflict = new RunStoreConflictError({ message: 'conflict' })
    let calls = 0
    const conflicted = {
      ...store,
      update: async () => {
        calls += 1
        throw conflict
      },
    }
    await expect(
      transition({ store: conflicted, runID: 'one', compute: () => ({ state: 'failed' }) }),
    ).rejects.toBe(conflict)
    expect(calls).toBe(5)
  })

  test('reports state changes only when state differs', async () => {
    const store = createMemoryRunStore()
    await store.create(record())
    expect(
      (await transition({ store, runID: 'one', compute: () => ({ updatedAt: 2 }) })).stateChanged,
    ).toBe(false)
    expect(
      (await transition({ store, runID: 'one', compute: () => ({ state: 'input_required' }) }))
        .stateChanged,
    ).toBe(true)
  })
})

describe('run queue', () => {
  test('serialises jobs for one run and allows different runs concurrently', async () => {
    const queue = createRunQueue()
    let release: (() => void) | undefined
    let entered = 0
    const first = queue.run('one', async () => {
      entered += 1
      await new Promise<void>((resolve) => {
        release = resolve
      })
    })
    const second = queue.run('one', async () => {
      entered += 1
    })
    await Promise.resolve()
    const other = queue.run('two', async () => {
      entered += 1
    })
    await other
    expect(entered).toBe(2)
    release?.()
    await Promise.all([first, second])
    expect(entered).toBe(3)
  })

  test('continues after a job rejects', async () => {
    const queue = createRunQueue()
    await expect(queue.run('one', async () => Promise.reject(new Error('failed')))).rejects.toThrow(
      'failed',
    )
    await expect(queue.run('one', async () => 'ok')).resolves.toBe('ok')
  })
})
