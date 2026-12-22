import {
  createEventQueue,
  type FlowControl,
  FlowControlError,
  type FlowEvent,
  type FlowSubscription,
} from '@mokei/flow-client'
import { HostErrors } from '@mokei/host-protocol'
import { isPublicError } from '@sozai/error'

import { InboxItemNotFoundError, RunNotFoundError } from './errors.js'
import type { FlowHost, StartRunParams } from './types.js'

export type LocalFlowControlExtras = {
  trace?: FlowControl['runs']['trace']
  prompt?: FlowControl['inbox']['prompt']
}

const hostReasons = [
  'FLOW_NOT_FOUND',
  'FLOW_INVALID',
  'RUN_NOT_FOUND',
  'INBOX_ITEM_NOT_FOUND',
  'INBOX_ANSWER_INVALID',
] as const

function toFlowControlError(error: unknown): FlowControlError {
  if (error instanceof FlowControlError) return error

  if (isPublicError(error)) {
    const reason = hostReasons.find((reason) => HostErrors.isDirect(error, reason))
    if (reason)
      return new FlowControlError(
        HostErrors.params(reason, { message: error.message, data: error.data, cause: error }),
      )
  }
  return new FlowControlError(
    HostErrors.params('INTERNAL_ERROR', { message: 'Flow request failed', cause: error }),
  )
}

async function call<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw toFlowControlError(error)
  }
}

async function subscribe(host: FlowHost, signal?: AbortSignal): Promise<FlowSubscription> {
  signal?.throwIfAborted()
  const offs: Array<() => void> = []
  const queue = createEventQueue({
    signal,
    teardown: () => {
      for (const off of offs.splice(0)) off()
    },
  })
  offs.push(
    host.events.on('run:state', (data) => queue.push({ type: 'run:state', data })),
    host.events.on('inbox:added', (data) => queue.push({ type: 'inbox:added', data })),
    host.events.on('inbox:settled', (data) => {
      return queue.push({ type: 'inbox:settled', data } satisfies FlowEvent)
    }),
  )
  return queue.subscription
}

export function createLocalFlowControl(
  host: FlowHost,
  extras: LocalFlowControlExtras = {},
): FlowControl {
  const control: FlowControl = {
    flows: {
      list: () => call(() => host.flows()),
      check: (definition) => {
        return call(async () => {
          const checked = await host.check(definition)
          const details = { warnings: checked.warnings, formatted: checked.formatted }
          return checked.issues
            ? { issues: [...checked.issues], ...details }
            : { value: checked.value, ...details }
        })
      },
    },
    runs: {
      start: (params) => call(() => host.start(params as StartRunParams)),
      get: (runID) => {
        return call(async () => {
          const snapshot = await host.get(runID)
          if (snapshot == null) throw new RunNotFoundError({ runID })
          return snapshot
        })
      },
      list: (filter) => call(() => host.list(filter)),
      cancel: (runID) => call(() => host.cancel(runID)),
    },
    inbox: {
      list: (filter) => call(() => host.inbox.list(filter)),
      get: (id) => {
        return call(() => {
          const item = host.inbox.get(id)
          if (item == null) throw new InboxItemNotFoundError({ itemID: id })
          return item
        })
      },
      answer: (id, content) => call(() => host.inbox.answer(id, content)),
      decline: (id, reason) => call(() => host.inbox.decline(id, reason)),
      cancel: (id) => call(() => host.inbox.cancel(id)),
    },
    subscribe: (signal) => subscribe(host, signal),
  }
  if (extras.trace != null) control.runs.trace = extras.trace
  if (extras.prompt != null) control.inbox.prompt = extras.prompt
  return control
}
