import {
  type ContextClient,
  type ContextTypes,
  ExtensionNotDeclaredError,
  MethodNotInRevisionError,
  openStream,
  UnsupportedProtocolVersionError,
} from '@mokei/context-client'
import type {
  EventOccurrence,
  EventsEvent,
  EventType,
  PollEventsResult,
  StreamEventsParams,
} from '@mokei/context-protocol'
import {
  EVENTS_ACTIVE_METHOD,
  EVENTS_ERROR,
  EVENTS_ERROR_METHOD,
  EVENTS_EVENT_METHOD,
  EVENTS_HEARTBEAT_METHOD,
  EVENTS_STREAM_METHOD,
  EVENTS_TERMINATED_METHOD,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  META_PROTOCOL_VERSION,
  META_SUBSCRIPTION_ID,
  METHOD_NOT_FOUND,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import {
  assertRetryPolicy,
  defer,
  getRetryDelay,
  MAX_DELAY_MS,
  onAbort,
  RetryExhaustedError,
  type RetryPolicy,
  ScheduledTimeout,
  sleep,
  whenAborted,
} from '@sozai/async'

import type { EventsClient } from './client.js'
import { toEventStreamFrame } from './frames.js'

/** How `watch` receives events. `auto` streams when the type lists `push`, else polls. */
export type WatchMode = 'auto' | 'stream' | 'poll'

export type WatchParams = {
  name: string
  arguments?: Record<string, unknown>
  /** Resume after this cursor; `null` or absent starts from now. */
  cursor?: string | null
  maxAgeMs?: number
  mode?: WatchMode
  /** Consecutive failures before the watch ends, 1 to 100; default 100. Success resets the count. */
  maxAttempts?: number
}

export type WatchItem =
  /** An occurrence; `cursor` is a safe resume point once this item is handled. */
  | { type: 'event'; event: EventOccurrence; cursor: string | null }
  /**
   * The server reported `truncated: true`: events may have been lost before what follows. The
   * `cursor` differs by delivery. Streaming: the `active` cursor, already past the gap, so
   * resuming from it does not report the gap again. Polling: the request cursor, from before the
   * batch that reported it, so resuming from it reports the gap again.
   */
  | { type: 'gap'; cursor: string | null }
  /** A recoverable error; the watch carries on. */
  | { type: 'error'; error: { code: number; message: string; data?: unknown } }

export type EventsWatchErrorParams = {
  code: number
  message: string
  data?: unknown
  cause?: unknown
}

/** The error every fatal watch ending carries: server refusal, local refusal or failure. */
export class EventsWatchError extends Error {
  code: number
  data?: unknown

  constructor(params: EventsWatchErrorParams) {
    super(params.message, { cause: params.cause })
    this.name = 'EventsWatchError'
    this.code = params.code
    if (params.data !== undefined) {
      this.data = params.data
    }
  }
}

const DEFAULT_MAX_ATTEMPTS = 100
const POLL_FLOOR_MS = 1_000
/** A stream is dead after this many granted heartbeat intervals of silence. */
const DEAD_HEARTBEATS = 3
/** Lowest heartbeat interval honoured, so a `heartbeatMs: 0` cannot spin reconnects. */
const MIN_HEARTBEAT_MS = 1_000
/** Silence allowed before `active` arrives: 3 x the default server heartbeat (30 s). */
const ACTIVE_DEADLINE_MS = 90_000
const DEDUP_WINDOW = 1_000
/**
 * Items buffered for a slow consumer. Frames are read continuously so heartbeat silence is measured
 * on arrival; at this size the stream is cancelled and reopened from the last cursor once drained.
 */
const MAX_BUFFERED_ITEMS = 1_000
/** Low watermark: a paused stream reopens (or the next poll runs) at this many waiting. */
const RESUME_BUFFERED_ITEMS = MAX_BUFFERED_ITEMS / 2
/** Error codes that end a watch instead of being retried. */
const FATAL_CODES: ReadonlySet<number> = new Set([
  EVENTS_ERROR.NOT_FOUND,
  EVENTS_ERROR.FORBIDDEN,
  EVENTS_ERROR.UNSUPPORTED,
  INVALID_PARAMS,
  METHOD_NOT_FOUND,
])

function clampDelay(ms: number, min: number): number {
  if (Number.isNaN(ms)) return min
  return Math.min(Math.max(ms, min), MAX_DELAY_MS)
}

function retryPolicy(maxAttempts = DEFAULT_MAX_ATTEMPTS): RetryPolicy {
  return { maxAttempts, backoff: { initialMs: 1_000, maxMs: 30_000, jitter: true } }
}

/** Full-jitter exponential backoff for reconnect `attempt` (0-based). */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  return getRetryDelay(retryPolicy(), attempt + 1, { random })
}

/** The most recent `limit` event ids, oldest evicted first. */
export class EventIDWindow {
  #ids = new Set<string>()
  #limit: number

  constructor(limit: number) {
    this.#limit = limit
  }

  get size(): number {
    return this.#ids.size
  }

  /** Records `id`; returns `false` if it was already within the window. */
  add(id: string): boolean {
    if (this.#ids.has(id)) {
      this.#ids.delete(id)
      this.#ids.add(id)
      return false
    }
    this.#ids.add(id)
    if (this.#ids.size > this.#limit) {
      const oldest = this.#ids.values().next().value as string
      this.#ids.delete(oldest)
    }
    return true
  }
}

/** The code a local refusal ends the watch with, or `null` for any other error. */
function localRefusalCode(error: unknown): number | null {
  if (error instanceof ExtensionNotDeclaredError) {
    return EVENTS_ERROR.UNSUPPORTED
  }
  if (
    error instanceof MethodNotInRevisionError ||
    error instanceof UnsupportedProtocolVersionError
  ) {
    return METHOD_NOT_FOUND
  }
  return null
}

/** The `EventsWatchError` to end the watch with, or `null` for an error to retry. */
function fatalError(error: unknown): EventsWatchError | null {
  if (error instanceof EventsWatchError) {
    return error
  }
  const local = localRefusalCode(error)
  if (local != null) {
    return new EventsWatchError({ code: local, message: (error as Error).message, cause: error })
  }
  if (error instanceof RPCError && FATAL_CODES.has(error.code)) {
    return new EventsWatchError({
      code: error.code,
      message: error.message,
      data: error.data,
      cause: error,
    })
  }
  return null
}

/** The error a watch ends with when a request failed because the client's connection closed. */
function closedError(cause: unknown): EventsWatchError {
  return new EventsWatchError({
    code: INTERNAL_ERROR,
    message: 'The client connection is closed',
    cause,
  })
}

/** Any error ending the watch, as an `EventsWatchError`. */
function toWatchError(error: unknown): EventsWatchError {
  return (
    fatalError(error) ??
    new EventsWatchError({
      code: error instanceof RPCError ? error.code : INTERNAL_ERROR,
      message: error instanceof Error ? error.message : String(error),
      data: error instanceof RPCError ? error.data : undefined,
      cause: error,
    })
  )
}

function errorItem(error: unknown): WatchItem {
  if (error instanceof RPCError) {
    return {
      type: 'error',
      error:
        error.data === undefined
          ? { code: error.code, message: error.message }
          : { code: error.code, message: error.message, data: error.data },
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { type: 'error', error: { code: INTERNAL_ERROR, message } }
}

/** The occurrence of an event frame: its cursor and the frame's own `_meta` stamps removed. */
function occurrence(params: EventsEvent): EventOccurrence {
  const {
    cursor: _cursor,
    _meta,
    ...event
  } = params as EventsEvent & {
    cursor: unknown
    _meta?: Record<string, unknown>
  }
  if (_meta != null) {
    const { [META_SUBSCRIPTION_ID]: _id, [META_PROTOCOL_VERSION]: _version, ...rest } = _meta
    if (Object.keys(rest).length > 0) {
      return { ...event, _meta: rest } as EventOccurrence
    }
  }
  return event as EventOccurrence
}

type Session = 'reconnect' | 'paused'

type Watcher = {
  signal: AbortSignal
  policy: RetryPolicy
  push(item: WatchItem): void
  /** Whether the consumer's buffer is full. */
  full(): boolean
  /** Resolves once the buffer is down to the low watermark; rejects when the watch stops. */
  room(): Promise<void>
}

/** Dead-stream deadline: `expired` resolves `null` after `ms` without a `reset`. */
function createDeadline(ms: number) {
  let timeout = ScheduledTimeout.in(ms)
  const deadline = {
    expired: whenAborted(timeout.signal).then(() => null),
    reset(next: number): void {
      timeout.cancel()
      timeout = ScheduledTimeout.in(next)
      deadline.expired = whenAborted(timeout.signal).then(() => null)
    },
    clear: () => timeout.cancel(),
  }
  return deadline
}

/** Drives one watch: resolves the mode, then streams or polls until cancelled or a fatal error. */
export function watchEvents<T extends ContextTypes>(
  client: ContextClient<T>,
  events: Pick<EventsClient, 'listAllEvents' | 'poll'>,
  params: WatchParams,
  options?: { signal?: AbortSignal },
): ReadableStream<WatchItem> {
  const policy = retryPolicy(params.maxAttempts)
  assertRetryPolicy(policy)
  const stop = new AbortController()
  const external = options?.signal
  let output: ReadableStreamDefaultController<WatchItem>
  let ended = false
  let waiter: (() => void) | null = null
  const wake = () => {
    waiter?.()
    waiter = null
  }
  const waitUntil = async (ready: () => boolean) => {
    while (!ready()) {
      const woken = defer<void>()
      waiter = woken.resolve
      await woken.promise
    }
  }
  onAbort(stop.signal, wake)

  const watcher: Watcher = {
    signal: stop.signal,
    policy,
    push: (item) => output.enqueue(item),
    full: () => (output.desiredSize ?? 0) <= 0,
    room: async () => {
      await waitUntil(
        () =>
          stop.signal.aborted ||
          (output.desiredSize ?? 0) >= MAX_BUFFERED_ITEMS - RESUME_BUFFERED_ITEMS,
      )
      if (stop.signal.aborted) throw stop.signal.reason
    },
  }

  const onExternalAbort = () => {
    ended = true
    detach()
    stop.abort(external?.reason)
    wake()
    try {
      output.close()
    } catch {
      // Already closed or errored.
    }
  }

  // A closed `ContextClient` never answers again: fail the watch instead of retrying.
  const onClientClosed = () => {
    if (stop.signal.aborted) return
    void fail(closedError(client.closedSignal.reason)).finally(detach)
  }
  // `let`: onExternalAbort may call detach before start assigns these.
  let offExternal = () => {}
  let offClientClosed = () => {}
  const detach = () => {
    offExternal()
    offClientClosed()
  }

  const run = async () => {
    const mode = await resolveMode(client, events, params, watcher)
    if (mode === 'stream') {
      await runStream(client, params, watcher)
    } else {
      await runPoll(events, params, watcher)
    }
  }

  const fail = async (error: unknown) => {
    stop.abort(error)
    await waitUntil(() => ended || (output.desiredSize ?? 0) >= MAX_BUFFERED_ITEMS)
    if (ended) return
    try {
      output.error(toWatchError(error))
    } catch {
      // Already closed or errored.
    }
  }

  return new ReadableStream<WatchItem>(
    {
      start: (controller) => {
        output = controller
        if (external?.aborted) {
          onExternalAbort()
          return
        }
        offExternal = onAbort(external, onExternalAbort)
        if (client.closedSignal.aborted) {
          onClientClosed()
          return
        }
        offClientClosed = onAbort(client.closedSignal, onClientClosed)
        run().then(
          () => {},
          (error: unknown) => {
            if (stop.signal.aborted) return
            void fail(error).finally(detach)
          },
        )
      },
      pull: wake,
      cancel: (reason) => {
        ended = true
        detach()
        stop.abort(reason ?? new Error('Watch cancelled'))
        wake()
      },
    },
    { highWaterMark: MAX_BUFFERED_ITEMS },
  )
}

/** Waits out the backoff after `failures` consecutive failures; ends the watch at the limit. */
async function backoff(watcher: Watcher, failures: number, error?: unknown): Promise<void> {
  if (failures >= watcher.policy.maxAttempts) {
    throw new EventsWatchError({
      code: INTERNAL_ERROR,
      message: `Watch gave up after ${failures} consecutive failures`,
      cause: new RetryExhaustedError({ attempts: failures, reason: 'attempts', cause: error }),
    })
  }
  await sleep(getRetryDelay(watcher.policy, failures), watcher.signal)
}

/** Lists the event types, retrying transient failures with backoff. */
async function listTypes(
  client: Pick<ContextClient, 'closedSignal'>,
  events: Pick<EventsClient, 'listAllEvents'>,
  watcher: Watcher,
): Promise<Array<EventType>> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await events.listAllEvents({ signal: watcher.signal })
    } catch (error) {
      if (watcher.signal.aborted) throw error
      const fatal = fatalError(error)
      if (fatal != null) throw fatal
      if (client.closedSignal.aborted) throw closedError(error)
      watcher.push(errorItem(error))
      await backoff(watcher, attempt + 1, error)
    }
  }
}

async function resolveMode(
  client: Pick<ContextClient, 'closedSignal'>,
  events: Pick<EventsClient, 'listAllEvents'>,
  params: WatchParams,
  watcher: Watcher,
): Promise<'stream' | 'poll'> {
  const types = await listTypes(client, events, watcher)
  const type = types.find((candidate) => candidate.name === params.name)
  if (type == null) {
    throw new EventsWatchError({
      code: EVENTS_ERROR.NOT_FOUND,
      message: `Unknown event type: ${params.name}`,
    })
  }
  const mode = params.mode ?? 'auto'
  const push = type.delivery.includes('push')
  const poll = type.delivery.includes('poll')
  if (mode === 'auto' && (push || poll)) {
    return push ? 'stream' : 'poll'
  }
  if ((mode === 'stream' && push) || (mode === 'poll' && poll)) {
    return mode
  }
  throw new EventsWatchError({
    code: EVENTS_ERROR.UNSUPPORTED,
    message: `Event type ${params.name} does not support ${mode === 'auto' ? 'poll or push' : mode} delivery`,
  })
}

type StreamState = {
  cursor: string | null
  attempt: number
  /** Last error a session caught, the cause if retries run out. */
  error?: unknown
  seen: EventIDWindow
}

async function runStream<T extends ContextTypes>(
  client: ContextClient<T>,
  params: WatchParams,
  watcher: Watcher,
): Promise<void> {
  const state: StreamState = {
    cursor: params.cursor ?? null,
    attempt: 0,
    seen: new EventIDWindow(DEDUP_WINDOW),
  }
  for (;;) {
    await watcher.room()
    const outcome = await streamSession(client, params, watcher, state)
    if (outcome === 'reconnect') {
      state.attempt++
      await backoff(watcher, state.attempt, state.error)
    }
  }
}

/** One `events/stream` request, read until it ends, dies, or the consumer falls behind. */
async function streamSession<T extends ContextTypes>(
  client: ContextClient<T>,
  params: WatchParams,
  watcher: Watcher,
  state: StreamState,
): Promise<Session> {
  const request: StreamEventsParams = {
    name: params.name,
    arguments: params.arguments ?? {},
    cursor: state.cursor,
  }
  if (params.maxAgeMs != null) {
    request.maxAgeMs = params.maxAgeMs
  }
  const { notifications } = openStream(client, EVENTS_STREAM_METHOD, request, {
    signal: watcher.signal,
  })
  const reader = notifications.getReader()
  const deadline = createDeadline(ACTIVE_DEADLINE_MS)
  let liveness = ACTIVE_DEADLINE_MS
  let active = false
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline.expired])
      if (next == null || next.done) {
        return 'reconnect'
      }
      const frame = toEventStreamFrame(next.value)
      // Checked before the `active` gate: a stream may be terminated before it opens.
      if (frame?.method === EVENTS_TERMINATED_METHOD) {
        const { error } = frame.params
        if (error.code === EVENTS_ERROR.RESOURCE_EXHAUSTED) {
          // Fell behind retention: resume from the last cursor; the next `active` reports the gap.
          return 'reconnect'
        }
        throw new EventsWatchError(error)
      }
      if (!active) {
        if (frame?.method !== EVENTS_ACTIVE_METHOD) {
          return 'reconnect'
        }
        active = true
        const heartbeatMs = clampDelay(frame.params.heartbeatMs, MIN_HEARTBEAT_MS)
        liveness = clampDelay(DEAD_HEARTBEATS * heartbeatMs, MIN_HEARTBEAT_MS)
        state.cursor = frame.params.cursor ?? state.cursor
        if (frame.params.truncated) {
          watcher.push({ type: 'gap', cursor: state.cursor })
        }
      } else if (frame == null || frame.method === EVENTS_ACTIVE_METHOD) {
        watcher.push({
          type: 'error',
          error: {
            code: INTERNAL_ERROR,
            message: 'Malformed events stream frame',
            data: { method: (next.value as { method?: unknown }).method },
          },
        })
      } else if (frame.method === EVENTS_EVENT_METHOD) {
        state.attempt = 0
        state.cursor = frame.params.cursor ?? state.cursor
        if (state.seen.add(frame.params.eventId)) {
          watcher.push({ type: 'event', event: occurrence(frame.params), cursor: state.cursor })
        }
      } else if (frame.method === EVENTS_HEARTBEAT_METHOD) {
        state.attempt = 0
        state.cursor = frame.params.cursor ?? state.cursor
      } else if (frame.method === EVENTS_ERROR_METHOD) {
        watcher.push({ type: 'error', error: frame.params.error })
      }
      if (frame != null) {
        // Only Events frames prove liveness.
        deadline.reset(liveness)
      }
      if (watcher.full()) {
        return 'paused'
      }
    }
  } catch (error) {
    if (watcher.signal.aborted) throw error
    const fatal = fatalError(error)
    if (fatal != null) throw fatal
    state.error = error
    watcher.push(errorItem(error))
    return 'reconnect'
  } finally {
    deadline.clear()
    reader.cancel().catch(() => {})
  }
}

async function runPoll(
  events: Pick<EventsClient, 'poll'>,
  params: WatchParams,
  watcher: Watcher,
): Promise<void> {
  const seen = new EventIDWindow(DEDUP_WINDOW)
  let cursor = params.cursor ?? null
  let attempt = 0
  for (;;) {
    await watcher.room()
    let result: PollEventsResult
    try {
      result = await events.poll(
        {
          name: params.name,
          arguments: params.arguments ?? {},
          cursor,
          ...(params.maxAgeMs == null ? {} : { maxAgeMs: params.maxAgeMs }),
        },
        { signal: watcher.signal },
      )
    } catch (error) {
      if (watcher.signal.aborted) throw error
      const fatal = fatalError(error)
      if (fatal != null) throw fatal
      watcher.push(errorItem(error))
      attempt++
      await backoff(watcher, attempt, error)
      continue
    }
    attempt = 0
    const before = cursor
    const after = result.cursor ?? cursor
    if (result.truncated) {
      watcher.push({ type: 'gap', cursor: before })
    }
    const last = result.events.length - 1
    for (const [index, event] of result.events.entries()) {
      if (seen.add(event.eventId)) {
        // Only the batch's end has a cursor.
        watcher.push({ type: 'event', event, cursor: index === last ? after : before })
      }
    }
    cursor = after
    if (!result.hasMore) {
      await sleep(clampDelay(result.nextPollMs, POLL_FLOOR_MS), watcher.signal)
    } else if (after === before) {
      // No progress: avoid spinning on the same cursor.
      await sleep(POLL_FLOOR_MS, watcher.signal)
    }
  }
}
