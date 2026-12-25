import {
  INTERNAL_ERROR,
  INVALID_REQUEST,
  type RequestID,
  type Response,
} from '@mokei/context-protocol'
import { defer } from '@sozai/async'

import { RPCError } from './error.js'

export const DEFAULT_MAX_CONCURRENT_REQUESTS = 100

export const DEFAULT_MAX_QUEUED_REQUESTS = 1000

export type RunRequest = (signal: AbortSignal) => Promise<Response | null>

export type RequestSchedulerParams = {
  maxConcurrentRequests?: number
  maxQueuedRequests?: number
}

type QueuedRequest = {
  controller: AbortController
  resolve: (response: Response | null) => void
  run: RunRequest
}

export class RequestScheduler {
  #maxConcurrent: number
  #maxQueued: number
  #queued: Map<RequestID, QueuedRequest> = new Map()
  #running: Map<RequestID, AbortController> = new Map()
  #detached: Map<RequestID, AbortController> = new Map()

  constructor(params: RequestSchedulerParams = {}) {
    this.#maxConcurrent = params.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS
    this.#maxQueued = params.maxQueuedRequests ?? DEFAULT_MAX_QUEUED_REQUESTS
  }

  get queuedCount(): number {
    return this.#queued.size
  }

  get runningCount(): number {
    return this.#running.size
  }

  get detachedCount(): number {
    return this.#detached.size
  }

  schedule(id: RequestID, run: RunRequest): Promise<Response | null> {
    if (this.#running.has(id) || this.#queued.has(id) || this.#detached.has(id)) {
      return Promise.resolve(
        new RPCError({
          code: INVALID_REQUEST,
          message: `Request id ${String(id)} is already in flight`,
        }).toResponse(id),
      )
    }
    if (this.#running.size < this.#maxConcurrent) {
      return this.#start(id, new AbortController(), run)
    }
    if (this.#queued.size >= this.#maxQueued) {
      return Promise.resolve(
        new RPCError({ code: INTERNAL_ERROR, message: 'Server busy' }).toResponse(id),
      )
    }
    const { promise, resolve } = defer<Response | null>()
    this.#queued.set(id, { controller: new AbortController(), resolve, run })
    return promise
  }

  cancel(id: RequestID): void {
    const queued = this.#queued.get(id)
    if (queued != null) {
      this.#queued.delete(id)
      queued.controller.abort()
      queued.resolve(null)
      return
    }
    ;(this.#running.get(id) ?? this.#detached.get(id))?.abort()
  }

  abortAll(reason: Error): void {
    for (const [id, queued] of Array.from(this.#queued.entries())) {
      this.#queued.delete(id)
      queued.controller.abort(reason)
      queued.resolve(null)
    }
    for (const controller of Array.from(this.#running.values())) {
      controller.abort(reason)
    }
    for (const controller of Array.from(this.#detached.values())) {
      controller.abort(reason)
    }
  }

  detach(id: RequestID): void {
    const controller = this.#running.get(id)
    if (controller == null) {
      return
    }
    this.#running.delete(id)
    this.#detached.set(id, controller)
    this.#drain()
  }

  completeDetached(id: RequestID): void {
    this.#detached.delete(id)
  }

  #start(id: RequestID, controller: AbortController, run: RunRequest): Promise<Response | null> {
    this.#running.set(id, controller)
    const reclaim = () => {
      this.#running.delete(id)
      this.#drain()
    }
    return run(controller.signal).then(
      (response) => {
        reclaim()
        return response
      },
      () => {
        reclaim()
        return null
      },
    )
  }

  #drain(): void {
    while (this.#running.size < this.#maxConcurrent) {
      const next = this.#queued.entries().next()
      if (next.done) {
        return
      }
      const [id, queued] = next.value
      this.#queued.delete(id)
      void this.#start(id, queued.controller, queued.run).then(queued.resolve)
    }
  }
}
