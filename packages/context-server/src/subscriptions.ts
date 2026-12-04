import type { RequestID, ServerNotification, SubscriptionFilter } from '@mokei/context-protocol'
import { defer } from '@sozai/async'
import type { EventsSource, UnsubscribeFunction } from '@sozai/event'

import type { ExtensionHub, ServerExtension } from './extension.js'
import type { ServerEvents } from './server.js'
import type { TaskManager } from './task-manager.js'
import type { TaskOwner } from './task-store.js'

export const DEFAULT_MAX_PENDING_FRAMES = 256

export class SubscriptionBackpressureError extends Error {
  constructor(params: SubscriptionBackpressureErrorParams) {
    super(
      `Subscription writer exceeded its backpressure bound of ${params.maxPendingFrames} pending frame(s)`,
      { cause: params.cause },
    )
    this.name = 'SubscriptionBackpressureError'
  }
}
export type SubscriptionBackpressureErrorParams = { maxPendingFrames: number; cause?: unknown }

export type SubscriptionSink = {
  writeNotification(notification: ServerNotification): Promise<void>
  close(reason?: Error): void
}

export type SubscriptionWriterParams = {
  sink: SubscriptionSink
  maxPendingFrames?: number
  onFailure: (error: Error) => void
}

type QueuedFrame = {
  notification: ServerNotification
  resolve: () => void
  reject: (reason: unknown) => void
}

export class SubscriptionWriter {
  #sink: SubscriptionSink
  #maxPendingFrames: number
  #onFailure: (error: Error) => void

  #queue: Array<QueuedFrame> = []
  #pending = 0
  #draining = false
  #failure: Error | null = null
  #idle: Promise<void> = Promise.resolve()
  #settleIdle: (() => void) | null = null

  constructor(params: SubscriptionWriterParams) {
    this.#sink = params.sink
    this.#maxPendingFrames = params.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES
    this.#onFailure = params.onFailure
  }

  enqueue(notification: ServerNotification): Promise<void> {
    if (this.#failure != null) {
      return Promise.reject(this.#failure)
    }
    if (this.#pending >= this.#maxPendingFrames) {
      const error = new SubscriptionBackpressureError({ maxPendingFrames: this.#maxPendingFrames })
      this.#fail(error, { notify: true })
      return Promise.reject(error)
    }

    if (this.#pending === 0) {
      this.#idle = new Promise((resolve) => {
        this.#settleIdle = resolve
      })
    }
    this.#pending++

    const { promise, resolve, reject } = defer<void>()
    this.#queue.push({ notification, resolve, reject })
    this.#drain()
    return promise
  }

  flush(): Promise<void> {
    return this.#idle
  }

  abort(reason: Error): void {
    this.#fail(reason, { notify: false })
  }

  #fail(error: Error, { notify }: { notify: boolean }): void {
    if (this.#failure != null) {
      return
    }
    this.#failure = error

    const queued = this.#queue
    this.#queue = []
    for (const frame of queued) {
      this.#pending--
      frame.reject(error)
    }

    if (notify) {
      this.#onFailure(error)
      this.#sink.close(error)
    }

    if (this.#pending === 0) {
      this.#settleIdle?.()
    }
  }

  #drain(): void {
    if (this.#draining || this.#failure != null) {
      return
    }
    const next = this.#queue.shift()
    if (next == null) {
      return
    }

    this.#draining = true
    this.#sink.writeNotification(next.notification).then(
      () => {
        this.#draining = false
        this.#pending--
        next.resolve()
        if (this.#pending === 0) {
          this.#settleIdle?.()
        }
        this.#drain()
      },
      (error: unknown) => {
        this.#draining = false
        this.#pending--
        const failure = error instanceof Error ? error : new Error(String(error))
        next.reject(failure)
        this.#fail(failure, { notify: true })
      },
    )
  }
}

export type SubscriptionEntry = {
  connectionID: string
  subscriptionID: RequestID
  filter: SubscriptionFilter
  acceptedTaskIDs?: Array<string>
  auth?: TaskOwner
  expiresAt?: number
  expire?: () => void
  deliver: (notification: ServerNotification) => Promise<void>
  complete: () => Promise<void>
}

export type SubscriptionHandle = {
  acknowledged: Promise<void>
  complete(): Promise<void>
  close(reason?: Error): void
}

export type SubscriptionHub = {
  acceptTaskIDs(taskIDs: Array<string>, auth?: TaskOwner): Promise<Array<string>>
  register(entry: SubscriptionEntry): SubscriptionHandle
  endAllGracefully(): Promise<void>
  /** @internal */
  notify(key: string, notification: ServerNotification): Promise<void>
  /** @internal */
  attachExtensions(extensions: ReadonlyArray<ServerExtension>): void
  dispose(): Promise<void>
}

export type CreateSubscriptionHubParams = {
  events: EventsSource<ServerEvents>
  tasks?: TaskManager
  extensions?: ReadonlyArray<ServerExtension>
}

type SubscriptionRecord = {
  entry: SubscriptionEntry
  handle: SubscriptionHandle
  expiryTimer?: ReturnType<typeof setTimeout>
}

export function createSubscriptionHub(params: CreateSubscriptionHubParams): SubscriptionHub {
  const connections: Map<string, Map<RequestID, SubscriptionRecord>> = new Map()

  function removeEntry(entry: SubscriptionEntry): void {
    const bySubscription = connections.get(entry.connectionID)
    if (bySubscription == null) {
      return
    }
    const record = bySubscription.get(entry.subscriptionID)
    if (record?.expiryTimer !== undefined) clearTimeout(record.expiryTimer)
    bySubscription.delete(entry.subscriptionID)
    if (bySubscription.size === 0) {
      connections.delete(entry.connectionID)
    }
  }

  function allRecords(): Array<SubscriptionRecord> {
    const records: Array<SubscriptionRecord> = []
    for (const bySubscription of connections.values()) {
      for (const record of bySubscription.values()) {
        records.push(record)
      }
    }
    return records
  }

  async function fanOut(
    notification: ServerNotification,
    matches: (filter: SubscriptionFilter) => boolean,
  ): Promise<void> {
    const targets = allRecords().filter((record) => matches(record.entry.filter))
    await Promise.allSettled(targets.map((record) => record.entry.deliver(notification)))
  }

  const unsubscribes: Array<UnsubscribeFunction> = [
    params.events.on('resourceUpdated', async ({ uri }) => {
      await fanOut(
        { jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri } },
        (filter) => filter.resourceSubscriptions?.includes(uri) ?? false,
      )
    }),
    params.events.on('toolsListChanged', async () => {
      await fanOut(
        { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
        (filter) => filter.toolsListChanged === true,
      )
    }),
    params.events.on('promptsListChanged', async () => {
      await fanOut(
        { jsonrpc: '2.0', method: 'notifications/prompts/list_changed' },
        (filter) => filter.promptsListChanged === true,
      )
    }),
    params.events.on('resourcesListChanged', async () => {
      await fanOut(
        { jsonrpc: '2.0', method: 'notifications/resources/list_changed' },
        (filter) => filter.resourcesListChanged === true,
      )
    }),
  ]

  if (params.tasks !== undefined) {
    const tasks = params.tasks
    unsubscribes.push(
      tasks.events.on('taskStatus', async (task) => {
        const notification = {
          jsonrpc: '2.0' as const,
          method: 'notifications/tasks' as const,
          params: task,
        } as ServerNotification
        const targets = allRecords().filter(({ entry }) =>
          entry.acceptedTaskIDs?.includes(task.taskId),
        )
        await Promise.allSettled(
          targets.map(async (record) => {
            const { entry } = record
            if (!(await tasks.canAccess(task.taskId, entry.auth))) return
            if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt * 1_000) return
            if (connections.get(entry.connectionID)?.get(entry.subscriptionID) !== record) return
            await entry.deliver(notification)
          }),
        )
      }),
    )
  }

  async function notify(key: string, notification: ServerNotification): Promise<void> {
    await fanOut(notification, (filter) => (filter as Record<string, unknown>)[key] === true)
  }

  const extensionHub: ExtensionHub = { notify }
  const attached = new Set<ServerExtension>()
  const detaches: Array<() => void> = []
  let disposed = false

  function attachExtensions(extensions: ReadonlyArray<ServerExtension>): void {
    if (disposed) return
    for (const extension of extensions) {
      if (attached.has(extension)) continue
      attached.add(extension)
      if (extension.attachHub != null) {
        try {
          detaches.push(extension.attachHub(extensionHub))
        } catch (cause) {
          attached.delete(extension)
          throw cause
        }
      }
    }
  }

  async function acceptTaskIDs(taskIDs: Array<string>, auth?: TaskOwner): Promise<Array<string>> {
    if (params.tasks === undefined) return []
    const accepted: Array<string> = []
    for (const taskID of taskIDs) {
      if (await params.tasks.canAccess(taskID, auth)) accepted.push(taskID)
    }
    return accepted
  }

  function register(entry: SubscriptionEntry): SubscriptionHandle {
    let settled = false
    let settlement: Promise<void> = Promise.resolve()

    const handle: SubscriptionHandle = {
      acknowledged: Promise.resolve(),
      complete(): Promise<void> {
        if (settled) {
          return settlement
        }
        settled = true
        removeEntry(entry)
        settlement = entry.complete()
        return settlement
      },
      close(_reason?: Error): void {
        if (settled) {
          return
        }
        settled = true
        removeEntry(entry)
      },
    }

    let bySubscription = connections.get(entry.connectionID)
    if (bySubscription == null) {
      bySubscription = new Map()
      connections.set(entry.connectionID, bySubscription)
    }
    const record: SubscriptionRecord = { entry, handle }
    bySubscription.set(entry.subscriptionID, record)
    if (entry.auth !== undefined && entry.expiresAt !== undefined) {
      record.expiryTimer = setTimeout(
        () => {
          handle.close()
          if (entry.expire !== undefined) entry.expire()
          else void entry.complete()
        },
        Math.max(0, entry.expiresAt * 1_000 - Date.now()),
      )
      record.expiryTimer.unref?.()
    }

    return handle
  }

  async function endAllGracefully(): Promise<void> {
    const records = allRecords()
    await Promise.all(records.map((record) => record.handle.complete()))
  }

  function teardown(): Array<unknown> {
    disposed = true
    const errors: Array<unknown> = []
    const run = (step: () => void): void => {
      try {
        step()
      } catch (cause) {
        errors.push(cause)
      }
    }
    for (const unsubscribe of unsubscribes.splice(0)) {
      run(unsubscribe)
    }
    for (const detach of detaches.splice(0)) {
      run(detach)
    }
    for (const record of allRecords()) {
      if (record.expiryTimer !== undefined) clearTimeout(record.expiryTimer)
    }
    connections.clear()
    return errors
  }

  async function dispose(): Promise<void> {
    const errors = teardown()
    if (errors.length === 1) {
      throw errors[0]
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Subscription hub teardown failed')
    }
  }

  try {
    attachExtensions(params.extensions ?? [])
  } catch (cause) {
    teardown()
    throw cause
  }

  return { acceptTaskIDs, register, endAllGracefully, notify, attachExtensions, dispose }
}
