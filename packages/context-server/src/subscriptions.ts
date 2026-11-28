import type { RequestID, ServerNotification, SubscriptionFilter } from '@mokei/context-protocol'
import { defer } from '@sozai/async'
import type { EventsSource, UnsubscribeFunction } from '@sozai/event'

import type { ExtensionHub, ServerExtension } from './extension.js'
import type { ServerEvents } from './server.js'
import type { TaskManager } from './task-manager.js'
import type { TaskOwner } from './task-store.js'

/**
 * Pending frames a `SubscriptionWriter` accepts before it treats the subscriber as too slow to
 * keep up. Well above what a healthy consumer should ever accumulate -- it exists purely as a
 * backstop against a stalled transport turning into unbounded memory growth.
 */
export const DEFAULT_MAX_PENDING_FRAMES = 256

/**
 * Thrown -- and handed to `onFailure`/`sink.close()` -- when a `SubscriptionWriter`'s queue would
 * grow past `maxPendingFrames`: the subscriber isn't draining notifications fast enough to keep
 * up with the stream.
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
 * Where a `SubscriptionWriter` delivers notifications. Deliberately has no `writeTerminalResult`:
 * the terminal result of the long-running request this subscription rides on flows through the
 * serving server's own RPC write path, not through this sink.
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
 * Serializes notification delivery to one `SubscriptionSink`.
 *
 * Frames handed to `enqueue()` are written one at a time, strictly in the order they were
 * enqueued, and never concurrently -- the next `writeNotification()` call is only made once the
 * previous one has settled. Each `enqueue()` call's returned promise settles when *that specific*
 * frame's `writeNotification()` settles, not when some later frame is written.
 *
 * Delivery is bounded by `maxPendingFrames`: a queue deeper than that means the subscriber isn't
 * draining fast enough, so the writer stops accepting further frames, reports a
 * `SubscriptionBackpressureError` through `onFailure`, and closes the sink.
 *
 * A real `writeNotification()` rejection is fatal too: the sink itself is broken, so the writer
 * stops draining, reports the rejection through `onFailure`, and closes the sink -- the same
 * path as backpressure, rather than silently looping forever against a dead sink.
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
   * Queues `notification` for delivery. Resolves once *this* frame's `writeNotification()` call
   * resolves, rejects if it rejects -- never settles early because a later frame was written.
   *
   * Rejects immediately, without touching the sink, once the writer has failed (backpressure or
   * `abort()`): callers stop being able to enqueue past that point.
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
   * Stops the writer: no further frame is accepted, and any frame still waiting in the queue
   * (not yet handed to the sink) rejects with `reason`. A frame already in flight finishes its
   * `writeNotification()` call undisturbed -- it cannot be un-sent.
   *
   * Unlike backpressure, an explicit `abort()` does not call `onFailure` or `sink.close()`: the
   * caller already knows why it stopped the writer and owns the sink's lifecycle.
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
        // A real write failure is fatal to the whole writer: looping back into #drain() here
        // would just keep calling writeNotification() on a sink that already proved broken.
        // Route it through the same fatal path as backpressure -- onFailure + sink.close() +
        // rejecting every still-queued frame -- then reject this in-flight frame's own promise
        // with the same error. Unlike the overflow branch, this frame's write itself failed, so
        // (unlike overflow, where an in-flight write is left to resolve normally) it rejects
        // rather than resolving.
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
 * What a served `subscriptions/listen` stream registers with the hub. Built by the serving
 * server: `deliver`/`complete` route through *its own* notify/held-request machinery, not the
 * hub's -- the hub only decides *whether* and *what* to send, never *how*.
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
 * Returned by `hub.register()`. `complete()` (graceful) and `close()` (abrupt) are the two
 * mutually-exclusive terminal paths for one subscription -- whichever is called first wins, the
 * other becomes a no-op. Both are idempotent and both remove the entry from the hub.
 */
export type SubscriptionHandle = {
  /**
   * Resolves once this subscription is safe to target for delivery. Callers are expected to
   * write (and await) the `notifications/subscriptions/acknowledged` frame *before* calling
   * `register()` -- so by the time a handle exists, the ack has already succeeded and this is
   * already resolved. It's exposed on the handle purely so callers have one place to await
   * subscription-readiness, without having to remember that invariant themselves.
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
  /**
   * Delivers `notification` to every entry whose registered filter has `key: true`.
   *
   * @internal
   */
  notify(key: string, notification: ServerNotification): Promise<void>
  /**
   * Calls `attachHub` of each extension not attached to this hub yet (by object identity); the
   * returned detaches run on {@link SubscriptionHub.dispose}. A throwing `attachHub` leaves its
   * extension unattached and rethrows; a no-op once the hub is disposed.
   *
   * @internal
   */
  attachExtensions(extensions: ReadonlyArray<ServerExtension>): void
  /**
   * Unsubscribes from the producer events, runs extension detaches and drops every entry. Every
   * step runs even when a detach throws; the promise then rejects with that error, or an
   * `AggregateError` when several threw.
   */
  dispose(): Promise<void>
}

export type CreateSubscriptionHubParams = {
  events: EventsSource<ServerEvents>
  tasks?: TaskManager
  /**
   * Extensions attached to the hub at creation (by object identity), so their hub-wide
   * notifications -- such as the Events extension's `notifications/events/list_changed` -- reach
   * `subscriptions/listen` streams. Over HTTP, pass the same extension objects given to every
   * per-POST server's `extensions`; a hub without them never sees those notifications. A
   * throwing `attachHub` fails creation, after detaching the extensions already attached.
   */
  extensions?: ReadonlyArray<ServerExtension>
}

type SubscriptionRecord = {
  entry: SubscriptionEntry
  handle: SubscriptionHandle
  expiryTimer?: ReturnType<typeof setTimeout>
}

/**
 * Shared cross-connection registry + producer fan-out. Nothing more: it decides *whether* a
 * given entry should see a given event and builds the base wire notification, then hands off to
 * `entry.deliver()` -- decoration (`subscriptionId`, `_meta`) and actual transport writes are the
 * serving server's job, not the hub's.
 *
 * Keyed `connectionID` then `subscriptionID`: two different connections can reuse the same
 * JSON-RPC id (e.g. both `0`) without colliding.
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
    // A disposed hub runs no detach anymore: attaching now would leak the subscription.
    if (disposed) return
    for (const extension of extensions) {
      if (attached.has(extension)) continue
      attached.add(extension)
      if (extension.attachHub != null) {
        try {
          detaches.push(extension.attachHub(extensionHub))
        } catch (cause) {
          // Not attached, so a later call may try again.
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

  /**
   * Runs every teardown step even when one throws: unsubscribes the producers, detaches every
   * extension, clears the expiry timers and drops the entries. Returns the errors thrown.
   */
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

  /** Rejects with the error a teardown step threw, or an `AggregateError` of several. */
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
    // Nothing else holds this hub to dispose it: undo what was attached, then fail creation.
    teardown()
    throw cause
  }

  return { acceptTaskIDs, register, endAllGracefully, notify, attachExtensions, dispose }
}
