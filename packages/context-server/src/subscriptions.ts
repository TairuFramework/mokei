import type { RequestID, ServerNotification, SubscriptionFilter } from '@mokei/context-protocol'
import { defer } from '@sozai/async'
import type { EventsSource, UnsubscribeFunction } from '@sozai/event'

import type { ExtensionHub, ServerExtension } from './extension.js'
import type { ServerEvents } from './server.js'
import type { TaskManager } from './task-manager.js'
import type { TaskOwner } from './task-store.js'

/**
 * Pending frames a `SubscriptionWriter` accepts before treating the subscriber as too slow; a
 * backstop against unbounded memory growth.
 */
export const DEFAULT_MAX_PENDING_FRAMES = 256

/**
 * Thrown (and passed to `onFailure`/`sink.close()`) when the queue would exceed `maxPendingFrames`.
 */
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

/**
 * Where a `SubscriptionWriter` delivers notifications. No terminal write: the terminal goes through
 * the server's RPC write path.
 */
export type SubscriptionSink = {
  writeNotification(notification: ServerNotification): Promise<void>
  close(reason?: Error): void
}

export type SubscriptionWriterParams = {
  sink: SubscriptionSink
  /** @default DEFAULT_MAX_PENDING_FRAMES */
  maxPendingFrames?: number
  /** Called at most once, when the writer stops itself: on backpressure, or when a write to
   * the sink itself rejects. */
  onFailure: (error: Error) => void
}

type QueuedFrame = {
  notification: ServerNotification
  resolve: () => void
  reject: (reason: unknown) => void
}

/**
 * Serializes delivery to one `SubscriptionSink` in enqueue order; each `enqueue()` settles with its
 * own frame's write. Exceeding `maxPendingFrames` or a rejected write is fatal: the writer stops,
 * reports via `onFailure`, and closes the sink.
 */
export class SubscriptionWriter {
  #sink: SubscriptionSink
  #maxPendingFrames: number
  #onFailure: (error: Error) => void

  // Frames accepted but not yet dispatched to the sink. The frame currently in flight (if any)
  // has already been shifted out of this array -- see #drain().
  #queue: Array<QueuedFrame> = []
  // Count of frames accepted but not yet settled: queued frames plus the one in flight, if any.
  // Checked against #maxPendingFrames on every enqueue() to decide whether to accept it.
  #pending = 0
  // True while a writeNotification() call is outstanding, so #drain() never starts a second one.
  #draining = false
  // Set once, either by backpressure or by abort(); once set, no further frame is accepted.
  #failure: Error | null = null
  // Resolves the next time #pending returns to 0. Recreated each time #pending leaves 0.
  #idle: Promise<void> = Promise.resolve()
  #settleIdle: (() => void) | null = null

  constructor(params: SubscriptionWriterParams) {
    this.#sink = params.sink
    this.#maxPendingFrames = params.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES
    this.#onFailure = params.onFailure
  }

  /**
   * Queues `notification`; settles with that frame's own write. Rejects immediately, without
   * touching the sink, once the writer has failed or aborted.
   */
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

  /** Resolves once every frame accepted so far has settled -- the queue is fully drained. */
  flush(): Promise<void> {
    return this.#idle
  }

  /**
   * Stops the writer: queued frames reject with `reason`; a frame in flight finishes (it cannot be
   * un-sent). Unlike backpressure, calls neither `onFailure` nor `sink.close()`: the caller owns
   * the sink.
   */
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
        // Fatal like backpressure (onFailure + sink.close() + reject queued frames); looping back
        // into #drain() would keep writing to a broken sink. Unlike overflow, this in-flight frame
        // rejects too.
        this.#draining = false
        this.#pending--
        const failure = error instanceof Error ? error : new Error(String(error))
        next.reject(failure)
        this.#fail(failure, { notify: true })
        // No further #drain(): #fail() has already emptied and rejected whatever was left
        // queued, and the writer refuses new frames from here on.
      },
    )
  }
}

/**
 * What a `subscriptions/listen` stream registers with the hub: `deliver`/`complete` use the serving
 * server's machinery; the hub decides only whether and what to send.
 */
export type SubscriptionEntry = {
  connectionID: string
  subscriptionID: RequestID
  filter: SubscriptionFilter
  acceptedTaskIDs?: Array<string>
  auth?: TaskOwner
  expiresAt?: number
  expire?: () => void
  /** Routes the notification through the serving server's own notify path. */
  deliver: (notification: ServerNotification) => Promise<void>
  /** Graceful teardown for *this* subscription: resolve the held terminal, await its write. */
  complete: () => Promise<void>
}

/**
 * Returned by `hub.register()`. `complete()` (graceful) and `close()` (abrupt) are mutually
 * exclusive, idempotent, and remove the entry; first wins.
 */
export type SubscriptionHandle = {
  /**
   * Resolves once safe to target; callers write the ack before `register()`, so it is already
   * resolved.
   */
  acknowledged: Promise<void>
  /** Graceful teardown: calls `entry.complete()`, resolves once it does. Idempotent. */
  complete(): Promise<void>
  /** Abrupt cancellation: no terminal write. Idempotent. */
  close(reason?: Error): void
}

export type SubscriptionHub = {
  acceptTaskIDs(taskIDs: Array<string>, auth?: TaskOwner): Promise<Array<string>>
  /** Registers `entry` and starts routing matching producer events to it. */
  register(entry: SubscriptionEntry): SubscriptionHandle
  /** Awaits `handle.complete()` for every currently-registered entry. */
  endAllGracefully(): Promise<void>
  /** Delivers to every entry whose filter has `key: true`. @internal */
  notify(key: string, notification: ServerNotification): Promise<void>
  /**
   * Attaches each extension not yet attached (by identity); a throwing `attachHub` leaves it
   * unattached and rethrows; no-op once disposed.
   *
   * @internal
   */
  attachExtensions(extensions: ReadonlyArray<ServerExtension>): void
  /** Unsubscribes producers, detaches extensions, drops entries; rejects with any step's error. */
  dispose(): Promise<void>
}

export type CreateSubscriptionHubParams = {
  events: EventsSource<ServerEvents>
  tasks?: TaskManager
  /**
   * Extensions attached at creation so their hub-wide notifications reach listen streams (over
   * HTTP, the same objects as each per-POST server's `extensions`). A throw fails creation.
   */
  extensions?: ReadonlyArray<ServerExtension>
}

type SubscriptionRecord = {
  entry: SubscriptionEntry
  handle: SubscriptionHandle
  expiryTimer?: ReturnType<typeof setTimeout>
}

/**
 * Cross-connection registry + producer fan-out: decides whether an entry sees an event; decoration
 * and writes are the server's job via `entry.deliver()`. Keyed `connectionID` then
 * `subscriptionID`.
 */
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
    // allSettled: one subscriber's delivery failure must not stop delivery to the others, and
    // must not surface as an unhandled rejection on the producer's emit() -- a broken delivery
    // path is the writer's own failure to report (onFailure), not the fan-out's.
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
    // A disposed hub runs no detach: attaching now would leak.
    if (disposed) return
    for (const extension of extensions) {
      if (attached.has(extension)) continue
      attached.add(extension)
      if (extension.attachHub != null) {
        try {
          detaches.push(extension.attachHub(extensionHub))
        } catch (cause) {
          // Allow a retry.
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
    // Shared first-settlement-wins guard between complete() and close(): whichever is *invoked*
    // first sets this synchronously, so a same-tick race is resolved by call order, not by which
    // one's own work happens to finish first.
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
      // `reason` (unused here) is for the caller's own cancellation plumbing -- e.g. aborting
      // the held request -- the hub has nothing to do with it beyond accepting the call.
      close(_reason?: Error): void {
        if (settled) {
          return
        }
        settled = true
        removeEntry(entry)
        // Abrupt path: no terminal write -- entry.complete() is never called.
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

  /** Runs every teardown step even when one throws; returns the errors. */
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
    // Nothing else holds this hub to dispose it.
    teardown()
    throw cause
  }

  return { acceptTaskIDs, register, endAllGracefully, notify, attachExtensions, dispose }
}
