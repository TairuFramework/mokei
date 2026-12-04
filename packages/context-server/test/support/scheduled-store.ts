import { createMemoryTaskStore, type TaskRecord, type TaskStore } from '../../src/task-store.js'

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function timerTurn(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const IDLE_TURNS = 2

export function createScheduledStore(seed: number): {
  store: TaskStore
  commits: Array<TaskRecord>
  drain(): Promise<void>
} {
  const base = createMemoryTaskStore()
  const random = mulberry32(seed)
  const queue: Array<() => void> = []
  const commits: Array<TaskRecord> = []
  let running = 0

  function schedule<T>(run: () => Promise<T>): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    queue.push(() => {
      running += 1
      run()
        .then(resolve, reject)
        .finally(() => {
          running -= 1
        })
    })
    return promise
  }

  async function settle(): Promise<void> {
    let idle = 0
    while (idle < IDLE_TURNS) {
      const queued = queue.length
      await turn()
      if (running > 0 || queue.length !== queued) idle = 0
      else idle += 1
    }
  }

  const store: TaskStore = {
    create: (record) => base.create(record),
    list: (filter) => base.list(filter),
    get: (taskID) => schedule(() => base.get(taskID)),
    update: (taskID, patch, expected) =>
      schedule(async () => {
        const updated = await base.update(taskID, patch, expected)
        commits.push(structuredClone(updated))
        return updated
      }),
    delete: (taskID) => schedule(() => base.delete(taskID)),
  }

  return {
    store,
    commits,
    async drain() {
      for (;;) {
        await settle()
        while (queue.length > 0) {
          const [release] = queue.splice(Math.floor(random() * queue.length), 1)
          release?.()
          await settle()
        }
        await timerTurn()
        await settle()
        if (queue.length === 0 && running === 0) return
      }
    },
  }
}
