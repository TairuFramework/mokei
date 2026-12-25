import type { SubscriptionFilter } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { describe, expect, test, vi } from 'vitest'

import { type ListenHandlers, type OpenListen, SubscriptionDriver } from '../src/subscriptions.js'
import { brandTransportFailure } from '../src/transport-failure.js'

const ACK = 'notifications/subscriptions/acknowledged'

function ackNotification(filter: SubscriptionFilter) {
  return { jsonrpc: '2.0' as const, method: ACK, params: { notifications: filter } }
}

function updatedNotification(uri: string) {
  return { jsonrpc: '2.0' as const, method: 'notifications/resources/updated', params: { uri } }
}

type FakeListen = {
  index: number
  filter: SubscriptionFilter
  handlers: ListenHandlers
  aborted: boolean
  abortReason?: Error
  ack: () => void
  notify: (n: unknown) => void
  close: (error?: Error) => void
  settle: (reason: 'result' | 'error' | 'cancel' | 'closed', error?: Error) => void
}

function makeHarness() {
  const opens: Array<FakeListen> = []
  const log: Array<string> = []

  const openListen: OpenListen = (filter, handlers) => {
    const index = opens.length + 1
    const rec: FakeListen = {
      index,
      filter,
      handlers,
      aborted: false,
      ack: () => {
        log.push(`ack:${index}`)
        handlers.onNotification(ackNotification(filter) as never)
      },
      notify: (n) => {
        handlers.onNotification(n as never)
      },
      close: (error) => {
        handlers.onSettle({ reason: 'closed', error })
      },
      settle: (reason, error) => {
        handlers.onSettle({ reason, error })
      },
    }
    opens.push(rec)
    log.push(`open:${index}`)
    return {
      exchange: new Promise(() => {}),
      abort: (reason?: Error) => {
        rec.aborted = true
        rec.abortReason = reason
        log.push(`abort:${index}`)
        handlers.onSettle({ reason: 'cancel', error: reason })
      },
    }
  }

  return { opens, log, openListen }
}

const immediateDelay = () => Promise.resolve()

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

type UnhandledRejectionProcess = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void
}

async function collectUnhandledRejections(run: () => Promise<void>): Promise<Array<unknown>> {
  const { process } = globalThis as unknown as { process: UnhandledRejectionProcess }
  const unhandled: Array<unknown> = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    await run()
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  return unhandled
}

describe('SubscriptionDriver', () => {
  test('subscribeResource settles only after ack, and retires the previous stream after promotion', async () => {
    const { opens, log, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay })

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    expect(opens.length).toBe(1)
    expect(opens[0]?.filter.resourceSubscriptions).toEqual(['file:///a'])

    let settled1 = false
    void p1.then(() => {
      settled1 = true
    })
    await flush()
    expect(settled1).toBe(false)

    opens[0]?.ack()
    await p1
    expect(settled1).toBe(true)

    const p2 = driver.subscribeResource({ uri: 'file:///b' })
    await flush()
    expect(opens.length).toBe(2)
    expect(opens[1]?.filter.resourceSubscriptions).toEqual(['file:///a', 'file:///b'])
    expect(opens[0]?.aborted).toBe(false)

    opens[1]?.ack()
    await p2
    expect(opens[0]?.aborted).toBe(true)
    expect(log).toEqual(['open:1', 'ack:1', 'open:2', 'ack:2', 'abort:1'])
  })

  test('drops a frame from a superseded generation', async () => {
    const { opens, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay })
    const received: Array<unknown> = []
    driver.onNotification((n) => received.push(n))

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    opens[0]?.ack()
    await p1

    const p2 = driver.subscribeResource({ uri: 'file:///b' })
    await flush()
    opens[1]?.ack()
    await p2

    opens[0]?.notify(updatedNotification('file:///a'))
    expect(received).toEqual([])

    opens[1]?.notify(updatedNotification('file:///b'))
    expect(received.length).toBe(1)
  })

  test('a candidate whose first frame is not `acknowledged` is a protocol error via the error sink', async () => {
    const { opens, openListen } = makeHarness()
    const errors: Array<Error> = []
    const driver = new SubscriptionDriver({
      openListen,
      delay: immediateDelay,
      onError: (e) => errors.push(e),
    })

    const p = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    opens[0]?.notify(updatedNotification('file:///a'))

    await expect(p).rejects.toThrow()
    expect(errors.length).toBe(1)
    expect(opens[0]?.aborted).toBe(true)
  })

  test('concurrent subscribeResource calls serialize, each on its own generation', async () => {
    const { opens, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay })

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    const p2 = driver.subscribeResource({ uri: 'file:///b' })
    await flush()

    expect(opens.length).toBe(1)
    expect(opens[0]?.filter.resourceSubscriptions).toEqual(['file:///a'])

    opens[0]?.ack()
    await p1
    await flush()

    expect(opens.length).toBe(2)
    expect(opens[1]?.filter.resourceSubscriptions).toEqual(['file:///a', 'file:///b'])

    opens[1]?.ack()
    await p2
    expect(opens[0]?.aborted).toBe(true)
  })

  test('a mid-flight stream close reconnects on the same queue, retaining the desired filter', async () => {
    const { opens, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay })

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    opens[0]?.ack()
    await p1

    opens[0]?.close()
    await flush()

    expect(opens.length).toBe(2)
    expect(opens[1]?.filter.resourceSubscriptions).toEqual(['file:///a'])

    opens[1]?.ack()
    await flush()

    const received: Array<unknown> = []
    driver.onNotification((n) => received.push(n))
    opens[1]?.notify(updatedNotification('file:///a'))
    expect(received.length).toBe(1)
  })

  test('a reconnect does not overtake an unacknowledged candidate', async () => {
    const { opens, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay })

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    opens[0]?.ack()
    await p1

    const pB = driver.subscribeResource({ uri: 'file:///b' })
    await flush()
    expect(opens.length).toBe(2)

    opens[0]?.close()
    await flush()
    expect(opens.length).toBe(2)

    opens[1]?.ack()
    await pB
    await flush()

    expect(opens.length).toBe(2)
    expect(opens[1]?.filter.resourceSubscriptions).toEqual(['file:///a', 'file:///b'])
  })

  test('reconnect backoff grows from 1s and caps at 30s', async () => {
    const { opens, openListen } = makeHarness()
    const requested: Array<number> = []
    const retries: Array<{ attempt: number; retryInMs: number }> = []
    let release: () => void = () => {}
    const delay = (ms: number) => {
      requested.push(ms)
      return new Promise<void>((resolve) => {
        release = () => resolve()
      })
    }
    const driver = new SubscriptionDriver({
      openListen,
      delay,
      onRetry: ({ attempt, retryInMs }) => retries.push({ attempt, retryInMs }),
    })

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    opens[0]?.ack()
    await p1

    const expected = [1000, 2000, 4000, 8000, 16000, 30000, 30000]
    opens[0]?.close()

    for (let i = 0; i < expected.length; i++) {
      await flush()
      expect(requested[i]).toBe(expected[i])
      release()
      await flush()
      opens[opens.length - 1]?.close()
    }

    expect(retries.map((r) => r.retryInMs)).toEqual(expected)
    expect(retries.map((r) => r.attempt)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  test('dispose() rejects and tears down an in-flight, unacknowledged candidate', async () => {
    const { opens, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay })

    const p = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    expect(opens.length).toBe(1)

    driver.dispose()
    await expect(p).rejects.toThrow()
    expect(opens[0]?.aborted).toBe(true)
  })

  test('ackTimeoutMs fails an unacknowledged candidate so the queue cannot wedge', async () => {
    const { opens, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay, ackTimeoutMs: 10 })

    vi.useFakeTimers()
    try {
      const p = driver.subscribeResource({ uri: 'file:///a' })
      const rejected = expect(p).rejects.toThrow(/timed out/)
      await vi.advanceTimersByTimeAsync(0)
      expect(opens.length).toBe(1)

      await vi.advanceTimersByTimeAsync(10)
      await rejected
      expect(opens[0]?.aborted).toBe(true)

      const p2 = driver.subscribeResource({ uri: 'file:///b' })
      await vi.advanceTimersByTimeAsync(0)
      expect(opens.length).toBe(2)
      opens[1]?.ack()
      await p2
    } finally {
      vi.useRealTimers()
    }
  })

  test('a reconnect candidate whose ack times out backs off and retries', async () => {
    const { opens, openListen } = makeHarness()
    const retries: Array<number> = []
    let release: () => void = () => {}
    const delay = () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
    const driver = new SubscriptionDriver({
      openListen,
      delay,
      ackTimeoutMs: 30,
      onRetry: ({ attempt }) => retries.push(attempt),
    })

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    opens[0]?.ack()
    await p1

    opens[0]?.close()
    await flush()
    expect(retries).toEqual([1])

    release()
    await flush()
    expect(opens.length).toBe(2)

    await new Promise((resolve) => setTimeout(resolve, 60))
    await flush()
    expect(retries).toEqual([1, 2])

    release()
    await flush()
    expect(opens.length).toBe(3)
  })

  test('dispose() unblocks a mutation queued behind a hung candidate', async () => {
    const { opens, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay })

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    const p2 = driver.subscribeResource({ uri: 'file:///b' })
    await flush()
    expect(opens.length).toBe(1)

    driver.dispose()
    await expect(p1).rejects.toThrow()
    await expect(p2).rejects.toThrow()
  })

  test('an already-aborted signal rejects without opening a listen', async () => {
    const { opens, openListen } = makeHarness()
    const driver = new SubscriptionDriver({ openListen, delay: immediateDelay })

    const controller = new AbortController()
    controller.abort(new Error('caller gone'))
    const p = driver.subscribeResource({ uri: 'file:///a', signal: controller.signal })

    await expect(p).rejects.toThrow('caller gone')
    await flush()
    expect(opens.length).toBe(0)
  })

  test('a throwing onRetry callback still schedules the reconnect', async () => {
    const { opens, openListen } = makeHarness()
    const errors: Array<Error> = []
    let firstRetry = true
    const driver = new SubscriptionDriver({
      openListen,
      delay: immediateDelay,
      onError: (error) => errors.push(error),
      onRetry: () => {
        if (firstRetry) {
          firstRetry = false
          throw new Error('onRetry blew up')
        }
      },
    })

    const p1 = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    opens[0]?.ack()
    await p1
    expect(opens.length).toBe(1)

    opens[0]?.close()
    await flush()
    expect(opens.length).toBe(2)
    opens[1]?.ack()
    await flush()

    expect(errors.some((error) => error.message === 'onRetry blew up')).toBe(true)
  })

  test('an onRetry callback that rejects is reported and the reconnect continues', async () => {
    const { opens, openListen } = makeHarness()
    const failure = new Error('onRetry blew up')
    const errors: Array<Error> = []
    const driver = new SubscriptionDriver({
      openListen,
      delay: immediateDelay,
      onError: (error) => errors.push(error),
      onRetry: async () => {
        throw failure
      },
    })

    const unhandled = await collectUnhandledRejections(async () => {
      const subscribed = driver.subscribeResource({ uri: 'file:///a' })
      await vi.waitFor(() => expect(opens).toHaveLength(1))
      opens[0]?.ack()
      await subscribed
      opens[0]?.close()
      await vi.waitFor(() => expect(opens).toHaveLength(2))
    })

    expect(unhandled).toEqual([])
    expect(errors).toEqual([failure])
  })

  test('an onError callback that rejects does not cause an unhandled rejection', async () => {
    const { opens, openListen } = makeHarness()
    const errors: Array<Error> = []
    const driver = new SubscriptionDriver({
      openListen,
      delay: immediateDelay,
      onError: async (error) => {
        errors.push(error)
        throw new Error('callback failed')
      },
    })

    const unhandled = await collectUnhandledRejections(async () => {
      const subscribed = driver.subscribeResource({ uri: 'file:///a' })
      await vi.waitFor(() => expect(opens).toHaveLength(1))
      opens[0]?.notify(updatedNotification('file:///a'))
      await expect(subscribed).rejects.toThrow()
    })

    expect(errors).toHaveLength(1)
    expect(unhandled).toEqual([])
  })

  test('a branded network error on listen is retried; an unbranded one stops', async () => {
    const { opens, openListen } = makeHarness()
    const retries: Array<number> = []
    const errors: Array<Error> = []
    const driver = new SubscriptionDriver({
      openListen,
      delay: immediateDelay,
      onRetry: (retry) => retries.push(retry.attempt),
      onError: (error) => errors.push(error),
    })
    const p = driver.subscribeResource({ uri: 'file:///a' })
    await flush()
    opens[0]?.ack()
    await p
    opens[0]?.close()
    await flush()
    expect(opens.length).toBe(2)

    opens[1]?.settle(
      'error',
      new RPCError({
        code: -32603,
        message: 'fetch failed',
        data: brandTransportFailure({}, { kind: 'network' }),
      }),
    )
    await flush()
    expect(retries.length).toBe(2)
    expect(opens.length).toBe(3)

    opens[2]?.settle('error', new RPCError({ code: -32603, message: 'boom' }))
    await flush()
    expect(opens.length).toBe(3)
    expect(errors.at(-1)?.message).toBe('boom')
  })
})
