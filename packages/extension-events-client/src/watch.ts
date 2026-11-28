import {
  type ContextClient,
  type ContextTypes,
  ExtensionNotDeclaredError,
  MethodNotInRevisionError,
  openStream,
  UnsupportedProtocolVersionError,
} from '@mokei/context-client'
import type { EventOccurrence, EventsEvent, StreamEventsParams } from '@mokei/context-protocol'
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

/**
 * The error every fatal watch ending carries: a server refusal (its code and data), a local
 * refusal (`cause` holds the original error) or an unexpected failure (`INTERNAL_ERROR`).
 */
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

const BACKOFF_BASE_MS = 1_000
const BACKOFF_CAP_MS = 30_000
const POLL_FLOOR_MS = 1_000
/** A stream is dead after this many granted heartbeat intervals of silence. */
const DEAD_HEARTBEATS = 3
/** Lowest heartbeat interval honoured, so a `heartbeatMs: 0` cannot spin reconnects. */
const MIN_HEARTBEAT_MS = 1_000
/** Silence allowed before `active` arrives: 3 x the default server heartbeat (30 s). */
const ACTIVE_DEADLINE_MS = 90_000
const DEDUP_WINDOW = 1_000
/**
 * Items buffered for a slow consumer. Stream frames are read continuously (so heartbeat
 * silence is measured on arrival, not on consumption); once this many items wait, the stream is
 * cancelled and reopened from the last buffered cursor when the consumer has read the buffer down
 * to {@link RESUME_BUFFERED_ITEMS}. Polling waits for the same low watermark before each request.
 */
const MAX_BUFFERED_ITEMS = 1_000
/** Low watermark: a paused stream reopens (or the next poll runs) once at most this many wait. */
const RESUME_BUFFERED_ITEMS = MAX_BUFFERED_ITEMS / 2
/**
 * Largest `setTimeout` delay: beyond a signed 32-bit integer, Node runs the timer after 1 ms (with
 * a `TimeoutOverflowWarning`), so longer delays are capped here instead.
 */
const MAX_TIMER_MS = 2_147_483_647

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
  return Math.min(Math.max(ms, min), MAX_TIMER_MS)
}

/** Full-jitter exponential backoff for reconnect `attempt` (0-based). */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  return random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt)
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
      // Refresh: a repeated id stays in the window.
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
  push(item: WatchItem): void
  /** Whether the consumer's buffer is full. */
  full(): boolean
  /** Resolves once the buffer is down to the low watermark; rejects when the watch stops. */
  room(): Promise<void>
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * A dead-stream deadline: `expired` resolves `null` once `ms` passes without a `reset`. Only what
 * proves the stream alive resets it, so other traffic cannot extend its liveness.
 */
function createDeadline(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let expire: (value: null) => void = () => {}
  const expired = new Promise<null>((resolve) => {
    expire = resolve
  })
  const reset = (next: number): void => {
    clearTimeout(timer)
    timer = setTimeout(() => expire(null), next)
  }
  reset(ms)
  return { expired, reset, clear: () => clearTimeout(timer) }
}

/**
 * Drives one watch: resolves the mode, then streams or polls until cancelled or a fatal error.
 * Payloads are passed through untouched; only the frame and result shapes are checked.
 */
export function watchEvents<T extends ContextTypes>(
  client: ContextClient<T>,
  events: Pick<EventsClient, 'listAllEvents' | 'poll'>,
  params: WatchParams,
  options?: { signal?: AbortSignal },
): ReadableStream<WatchItem> {
  const stop = new AbortController()
  const external = options?.signal
  let output: ReadableStreamDefaultController<WatchItem>
  // Set once the consumer cancelled or the external signal closed the stream.
  let ended = false
  let waiter: (() => void) | null = null
  const wake = () => {
    waiter?.()
    waiter = null
  }
  /** Waits until `ready()` holds, re-checking each time the consumer reads or the watch stops. */
  const waitUntil = async (ready: () => boolean) => {
    while (!ready()) {
      await new Promise<void>((resolve) => {
        waiter = resolve
      })
    }
  }
  stop.signal.addEventListener('abort', wake, { once: true })

  const watcher: Watcher = {
    signal: stop.signal,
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

  // A closed `ContextClient` never answers again: once its `closedSignal` aborts, every loop and
  // backoff wait ends (they all run on `stop`) and the watch fails with `closedError`.
  const onClientClosed = () => {
    if (stop.signal.aborted) return
    void fail(closedError(client.closedSignal.reason)).finally(detach)
  }
  const detach = () => {
    external?.removeEventListener('abort', onExternalAbort)
    client.closedSignal.removeEventListener('abort', onClientClosed)
  }

  const run = async () => {
    const mode = await resolveMode(client, events, params, watcher)
    if (mode === 'stream') {
      await runStream(client, params, watcher)
    } else {
      await runPoll(events, params, watcher)
    }
  }

  /** Ends the watch with `error` once the consumer has read every buffered item. */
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
        external?.addEventListener('abort', onExternalAbort, { once: true })
        if (client.closedSignal.aborted) {
          onClientClosed()
          return
        }
        client.closedSignal.addEventListener('abort', onClientClosed, { once: true })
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

/**
 * Lists the event types, retrying transient failures with backoff like reconnects. A failure once
 * the client's connection closed is fatal: a closed `ContextClient` never answers again.
 */
async function listTypes(
  client: Pick<ContextClient, 'closedSignal'>,
  events: Pick<EventsClient, 'listAllEvents'>,
  watcher: Watcher,
): Promise<Awaited<ReturnType<EventsClient['listAllEvents']>>> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await events.listAllEvents({ signal: watcher.signal })
    } catch (error) {
      if (watcher.signal.aborted) throw error
      const fatal = fatalError(error)
      if (fatal != null) throw fatal
      if (client.closedSignal.aborted) throw closedError(error)
      watcher.push(errorItem(error))
      await sleep(backoffDelay(attempt), watcher.signal)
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

type StreamState = { cursor: string | null; attempt: number; seen: EventIDWindow }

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
      await sleep(backoffDelay(state.attempt), watcher.signal)
      state.attempt++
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
        // No Events frame within the deadline, or a close with or without a terminal result.
        return 'reconnect'
      }
      const frame = toEventStreamFrame(next.value)
      // Checked before the `active` gate: a stream may be terminated before it opens.
      if (frame?.method === EVENTS_TERMINATED_METHOD) {
        const { error } = frame.params
        if (error.code === EVENTS_ERROR.RESOURCE_EXHAUSTED) {
          // Fell behind the server's retention: resume from the last cursor; the next
          // `active` reports the gap.
          return 'reconnect'
        }
        throw new EventsWatchError(error)
      }
      if (!active) {
        if (frame?.method !== EVENTS_ACTIVE_METHOD) {
          // A stream must open with `active`: treat anything else as a dead stream.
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
        // Only an Events frame proves the stream alive; other notifications on it do not.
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
    let result: Awaited<ReturnType<EventsClient['poll']>>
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
      await sleep(backoffDelay(attempt), watcher.signal)
      attempt++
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
        // Only the batch's end has a cursor: earlier events resume from before the batch.
        watcher.push({ type: 'event', event, cursor: index === last ? after : before })
      }
    }
    cursor = after
    if (!result.hasMore) {
      await sleep(clampDelay(result.nextPollMs, POLL_FLOOR_MS), watcher.signal)
    } else if (after === before) {
      // `hasMore` without progress: polling again at once would spin on the same cursor.
      await sleep(POLL_FLOOR_MS, watcher.signal)
    }
  }
}
