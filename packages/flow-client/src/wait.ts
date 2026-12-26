import { sleep } from '@sozai/async'

import { raceAbort } from './abort.js'
import { isFlowControlError } from './errors.js'
import {
  type FlowControl,
  type FlowEvent,
  type FlowRunSnapshot,
  type InboxItem,
  type PendingItem,
  type RunStatus,
  TERMINAL_RUN_STATES,
} from './types.js'

const MAX_STATUS_READS = 3
const INITIAL_BACKOFF_MS = 250
const MAX_BACKOFF_MS = 2_000

export function isTerminalRun(run: { state: FlowRunSnapshot['state'] }): boolean {
  return TERMINAL_RUN_STATES.includes(run.state)
}

function toPendingItem(item: InboxItem, canPrompt: boolean): PendingItem {
  if (item.kind === 'approval') {
    return { id: item.id, kind: 'approval', plan: { tools: [...item.plan.tools] }, canPrompt }
  }
  return {
    id: item.id,
    kind: 'input',
    message: item.message,
    requestedSchema: item.requestedSchema,
    canPrompt,
  }
}

export function toRunStatus(snapshot: FlowRunSnapshot, pending: Array<PendingItem>): RunStatus {
  const status: RunStatus = { runID: snapshot.runID, state: snapshot.state, pending }
  if (snapshot.result !== undefined) status.result = snapshot.result
  if (snapshot.error !== undefined) status.error = snapshot.error
  return status
}

export async function runStatus(control: FlowControl, runID: string): Promise<RunStatus> {
  const canPrompt = typeof control.inbox.prompt === 'function'
  let snapshot = await control.runs.get(runID)
  for (let reads = 1; ; reads++) {
    if (isTerminalRun(snapshot)) return toRunStatus(snapshot, [])
    const items = await control.inbox.list({ runID })
    const latest = await control.runs.get(runID)
    if (latest.state === snapshot.state || reads >= MAX_STATUS_READS) {
      const pending = isTerminalRun(latest)
        ? []
        : items.filter((item) => item.runID === runID).map((item) => toPendingItem(item, canPrompt))
      return toRunStatus(latest, pending)
    }
    snapshot = latest
  }
}

export function isActionable(status: RunStatus): boolean {
  return isTerminalRun(status) || status.pending.length > 0
}

function pendingKey(status: RunStatus): string {
  return status.pending
    .map((item) => item.id)
    .sort()
    .join('\n')
}

export function hasChanged(previous: RunStatus): (status: RunStatus) => boolean {
  const previousPending = pendingKey(previous)
  const previousResult = JSON.stringify(previous.result)
  const previousError = JSON.stringify(previous.error)
  return (status) => {
    return (
      status.state !== previous.state ||
      pendingKey(status) !== previousPending ||
      JSON.stringify(status.result) !== previousResult ||
      JSON.stringify(status.error) !== previousError
    )
  }
}

export type WaitForRunOptions = {
  until: (status: RunStatus) => boolean
  timeoutMs: number
  signal?: AbortSignal
}

export type WaitForRunResult = { status: RunStatus; timedOut: boolean }

function concernsRun(event: FlowEvent, runID: string): boolean {
  switch (event.type) {
    case 'run:state':
      return event.data.runID === runID
    case 'inbox:added':
      return event.data.runID === runID
    case 'inbox:settled':
      return event.data.item.runID === runID
    default:
      return false
  }
}

function isRetryable(error: unknown): boolean {
  if (isFlowControlError(error, 'DISCONNECTED')) return true
  if (isFlowControlError(error, 'FLOW_UNAVAILABLE')) {
    const status = error.data?.status as { state?: unknown } | undefined
    return status?.state === 'starting'
  }
  return false
}

export async function waitForRun(
  control: FlowControl,
  runID: string,
  options: WaitForRunOptions,
): Promise<WaitForRunResult> {
  const { until, timeoutMs, signal } = options
  signal?.throwIfAborted()

  const stop = new AbortController()
  const onAbort = () => stop.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => stop.abort(), timeoutMs)

  let latest: RunStatus | undefined
  let lastError: unknown
  let backoff = INITIAL_BACKOFF_MS

  const read = async (): Promise<RunStatus> => {
    const status = await raceAbort(runStatus(control, runID), stop.signal)
    latest = status
    return status
  }

  try {
    while (!stop.signal.aborted) {
      try {
        const subscription = await raceAbort(control.subscribe(stop.signal), stop.signal)
        try {
          const status = await read()
          if (until(status)) return { status, timedOut: false }
          backoff = INITIAL_BACKOFF_MS
          for await (const event of subscription) {
            if (!concernsRun(event, runID)) continue
            const next = await read()
            if (until(next)) return { status: next, timedOut: false }
          }
        } finally {
          subscription.close()
        }
        if (stop.signal.aborted) break
      } catch (error) {
        if (stop.signal.aborted) break
        if (!isRetryable(error)) throw error
        lastError = error
      }
      await sleep(backoff, stop.signal).catch(() => {})
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
    }

    if (signal?.aborted) throw signal.reason
    if (latest == null) {
      if (lastError !== undefined) throw lastError
      const status = await raceAbort(runStatus(control, runID), signal)
      return { status, timedOut: true }
    }
    return { status: latest, timedOut: true }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    if (!stop.signal.aborted) stop.abort()
  }
}
