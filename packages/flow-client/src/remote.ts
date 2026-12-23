import type { Client } from '@enkaku/client'
import { EnkakuErrors } from '@enkaku/protocol'
import { HostErrors, type HostEvent, type Protocol } from '@mokei/host-protocol'
import { getErrorDetails } from '@sozai/error'
import type { FromSchema } from '@sozai/schema'

import { raceAbort } from './abort.js'
import { FLOW_CONTROL_ERROR_REASONS, FlowControlError, isFlowControlError } from './errors.js'
import { createEventQueue } from './subscription.js'
import type { FlowControl, FlowEvent, FlowSubscription } from './types.js'

type CheckParam = FromSchema<Protocol['flows.check']['param']>
type AnswerParam = FromSchema<Protocol['inbox.answer']['param']>

const handlerReasons = FLOW_CONTROL_ERROR_REASONS.filter((reason) => reason !== 'DISCONNECTED')
const FLOW_EVENT_TYPE_LIST = ['run:state', 'inbox:added', 'inbox:settled'] as const
const FLOW_EVENT_TYPES: ReadonlySet<string> = new Set(FLOW_EVENT_TYPE_LIST)

function createDisconnectedError(cause?: unknown): FlowControlError {
  return new FlowControlError(
    HostErrors.params('DISCONNECTED', {
      message: 'Lost connection to the flow daemon',
      ...(cause === undefined ? {} : { cause }),
    }),
  )
}

function isTransportFailure(error: object): boolean {
  if ('syscall' in error) return true
  const { code } = error as { code?: unknown }
  return typeof code === 'string' && code.startsWith('ERR_STREAM_')
}

function toFlowControlError(error: unknown): FlowControlError {
  if (isFlowControlError(error)) return error
  const message =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
      ? error.message
      : 'Flow request failed'
  const details = getErrorDetails(error)
  if (details && HostErrors.isDirect(error, ...handlerReasons)) {
    return new FlowControlError({ code: details.code, data: details.data, message, cause: error })
  }
  if (EnkakuErrors.isDirect(error, 'CONNECTION_FAILED', 'CONNECTION_LOST', 'CLIENT_CLOSED'))
    return createDisconnectedError(error)
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    !isTransportFailure(error)
  ) {
    const { code, data } = HostErrors.params('INTERNAL_ERROR', { message })
    return new FlowControlError({ code, data, message, cause: error })
  }
  return createDisconnectedError(error)
}

function normalize(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) throw signal.reason
  throw toFlowControlError(error)
}

async function call<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await work()
  } catch (error) {
    normalize(error, signal)
  }
}

async function subscribe(
  client: Client<Protocol>,
  signal?: AbortSignal,
): Promise<FlowSubscription> {
  signal?.throwIfAborted()

  const stream = client.createStream('events', { param: { types: [...FLOW_EVENT_TYPE_LIST] } })
  const queue = createEventQueue({
    signal,
    teardown: () => {
      offReplaced()
      stream.close()
    },
  })
  const offReplaced = client.events.on('transportReplaced', () => {
    queue.fail(createDisconnectedError())
  })

  void (async () => {
    const reader = stream.readable.getReader()
    try {
      while (true) {
        const next = await reader.read()
        if (next.done) break
        const event = next.value as HostEvent
        if (FLOW_EVENT_TYPES.has(event.type)) {
          queue.push({ type: event.type, data: (event as { data: unknown }).data } as FlowEvent)
        }
      }
      queue.fail(createDisconnectedError())
    } catch (error) {
      queue.fail(createDisconnectedError(error))
    } finally {
      reader.releaseLock()
    }
  })()

  try {
    await raceAbort(client.request('info', { signal }), signal)
  } catch (error) {
    queue.subscription.close()
    normalize(error, signal)
  }
  const failure = queue.undeliveredFailure()
  if (failure != null) {
    throw failure
  }

  return queue.subscription
}

export function createRemoteFlowControl(client: Client<Protocol>): FlowControl {
  return {
    flows: {
      list: () => call(() => client.request('flows.list')),
      check: (definition) => {
        return call(() => client.request('flows.check', { param: { definition } as CheckParam }))
      },
    },
    runs: {
      start: (params) => call(() => client.request('runs.start', { param: params })),
      get: (runID) => call(() => client.request('runs.get', { param: { runID } })),
      list: (filter) => call(() => client.request('runs.list', { param: filter ?? {} })),
      cancel: (runID) => call(() => client.request('runs.cancel', { param: { runID } })),
      trace: (runID) => call(() => client.request('runs.trace', { param: { runID } })),
    },
    inbox: {
      list: (filter) => call(() => client.request('inbox.list', { param: filter ?? {} })),
      get: (id) => call(() => client.request('inbox.get', { param: { id } })),
      answer: (id, content) => {
        return call(async () => {
          const param = (content === undefined ? { id } : { id, content }) as AnswerParam
          await client.request('inbox.answer', { param })
        })
      },
      decline: (id, reason) => {
        return call(async () => {
          await client.request('inbox.decline', {
            param: reason === undefined ? { id } : { id, reason },
          })
        })
      },
      cancel: (id) => {
        return call(async () => {
          await client.request('inbox.cancel', { param: { id } })
        })
      },
      prompt: (id, signal) => {
        return call(async () => {
          const config = signal === undefined ? { param: { id } } : { param: { id }, signal }
          const result = await client.request('inbox.prompt', config)
          return result.action
        }, signal)
      },
    },
    subscribe: (signal) => subscribe(client, signal),
  }
}
