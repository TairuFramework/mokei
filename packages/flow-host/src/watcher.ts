import type { ContextClient } from '@mokei/context-client'
import type { DetailedTask } from '@mokei/context-protocol'
import { getMokeiLogger } from '@mokei/logger'
import { sleep } from '@sozai/async'

import { isTaskNotFound } from './run-helpers.js'

type LoopParams = {
  runID: string
  taskID: string
  signal: AbortSignal
  ready: () => void
  rejectInitial: (error: unknown) => void
}

export function createWatchers(params: {
  withRun<T>(runID: string, work: () => T): T
  client: ContextClient
  pollMs: number
  apply(runID: string, task: DetailedTask, reconciled: () => void): Promise<boolean>
  interrupted(runID: string): Promise<void>
}) {
  const logger = getMokeiLogger('flow-host')
  const watchers = new Map<
    string,
    {
      controller: AbortController
      initial: Promise<void>
      reject(error: unknown): void
      loop: Promise<void>
    }
  >()
  let stopped = false
  let stopping: Promise<void> | undefined
  async function loop({ runID, taskID, signal, ready, rejectInitial }: LoopParams) {
    let failures = 0
    let readSnapshot = false
    while (!signal.aborted) {
      let delay = params.pollMs
      try {
        const task = await params.client.tasks.get(taskID)
        readSnapshot = true
        if (signal.aborted) return
        const terminal = await params.apply(runID, task, ready)
        ready()
        if (signal.aborted || terminal) return
        failures = 0
      } catch (error) {
        if (signal.aborted) return
        logger.warn('Task poll failed for {runID}: {error}', { runID, error })
        if (isTaskNotFound(error)) {
          await params.interrupted(runID)
          ready()
          return
        }
        if (!readSnapshot) rejectInitial(error)
        failures += 1
        delay = Math.min(5000, Math.max(1, params.pollMs) * 2 ** Math.min(failures, 20))
      }
      await sleep(delay, signal).catch(() => {})
    }
  }
  return {
    watch(runID: string, taskID: string): Promise<void> {
      const existing = watchers.get(runID)
      if (existing !== undefined && !stopped) return existing.initial
      const initial = Promise.withResolvers<void>()
      void initial.promise.catch(() => undefined)
      if (stopped) {
        initial.reject(new Error('Task watcher stopped'))
        return initial.promise
      }
      const controller = new AbortController()
      const work = Promise.resolve()
        .then(() => {
          return params.withRun(runID, () => {
            return loop({
              runID,
              taskID,
              signal: controller.signal,
              ready: initial.resolve,
              rejectInitial: initial.reject,
            })
          })
        })
        .catch((error) => {
          initial.reject(error)
          logger.error('Task watcher failed for {runID}: {error}', { runID, error })
        })
        .finally(() => {
          if (watchers.get(runID)?.controller === controller) watchers.delete(runID)
        })
      watchers.set(runID, {
        controller,
        initial: initial.promise,
        reject: initial.reject,
        loop: work,
      })
      return initial.promise
    },
    unwatch(runID: string): void {
      watchers.get(runID)?.controller.abort()
    },
    stop(): Promise<void> {
      if (stopping !== undefined) return stopping
      stopped = true
      const pending = Array.from(watchers.values())
      for (const watcher of pending) {
        watcher.controller.abort()
        watcher.reject(new Error('Task watcher stopped'))
      }
      stopping = Promise.allSettled(pending.map((watcher) => watcher.loop)).then(() => {
        watchers.clear()
      })
      return stopping
    },
  }
}
