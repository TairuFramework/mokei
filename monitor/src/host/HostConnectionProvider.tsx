import type { Client } from '@enkaku/client'
import type { HostEvent, HostInfoResult, Protocol } from '@mokei/host-protocol'
import { createContext, type ReactNode, useCallback, useEffect, useReducer, useRef } from 'react'

import { createHostClient } from './client.js'

function noop() {}

export type HostConnection = {
  client: Client<Protocol>
  epoch: number
  connected: boolean
  restarted: boolean
  subscribe<T extends HostEvent['type']>(
    types: Array<T>,
    listener: (event: Extract<HostEvent, { type: T }>, epoch: number) => void,
  ): () => void
  info: HostInfoResult | undefined
}

export const HostConnectionContext = createContext<HostConnection | null>(null)

export type HostConnectionState =
  | { status: 'initial' }
  | {
      status: 'connecting' | 'disconnected' | 'connected' | 'restarted'
      connection: HostConnection
    }

export type HostConnectionAction =
  | { type: 'connect'; connection: HostConnection }
  | { type: 'fail' }
  | { type: 'restart' }
  | { type: 'hide' }
  | { type: 'status'; status: HostInfoResult['flowService'] }
  | { type: 'ready'; info: HostInfoResult }

function hostConnectionReducer(
  state: HostConnectionState,
  action: HostConnectionAction,
): HostConnectionState {
  if (action.type === 'connect') return { status: 'connecting', connection: action.connection }
  if (state.status === 'initial') return state
  const connection = state.connection
  switch (action.type) {
    case 'fail':
      return {
        status: 'disconnected',
        connection: { ...connection, connected: false, info: undefined },
      }
    case 'restart':
      return {
        status: 'restarted',
        connection: { ...connection, connected: false, restarted: true },
      }
    case 'hide':
      return { status: 'disconnected', connection: { ...connection, connected: false } }
    case 'status':
      return {
        ...state,
        connection: {
          ...connection,
          info: connection.info && { ...connection.info, flowService: action.status },
        },
      }
    case 'ready':
      return {
        status: 'connected',
        connection: { ...connection, connected: true, info: action.info },
      }
  }
}

type Subscriber = { types: Set<HostEvent['type']>; listener(event: HostEvent, epoch: number): void }

export function HostConnectionProvider({ children }: { children: ReactNode }) {
  const [lifecycle, dispatchConnection] = useReducer(hostConnectionReducer, { status: 'initial' })
  const state = lifecycle.status === 'initial' ? null : lifecycle.connection
  const subscribers = useRef(new Set<Subscriber>())
  const subscribe = useCallback<HostConnection['subscribe']>((types, listener) => {
    const subscriber: Subscriber = {
      types: new Set(types),
      listener: listener as Subscriber['listener'],
    }
    subscribers.current.add(subscriber)
    return () => {
      subscribers.current.delete(subscriber)
    }
  }, [])

  useEffect(() => {
    let stopped = false
    let restarted = false
    let epoch = 0
    let failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let teardown = noop

    function connect() {
      if (stopped || restarted) return
      const connectionEpoch = epoch
      let active = true
      const abort = new AbortController()
      let closeStream = noop
      const off: Array<() => void> = []
      const cleanup = () => {
        if (!active) return
        active = false
        for (const remove of off) remove()
        abort.abort()
        closeStream()
        void client.dispose().catch(noop)
      }
      function fail() {
        if (!active || stopped || restarted) return
        dispatchConnection({ type: 'fail' })
        cleanup()
        timer = setTimeout(
          () => {
            epoch++
            connect()
          },
          Math.min(500 * 2 ** failures++, 10_000),
        )
      }
      function restart() {
        if (stopped || restarted) return
        restarted = true
        if (timer != null) clearTimeout(timer)
        dispatchConnection({ type: 'restart' })
        teardown()
      }
      const observedFetch: typeof fetch = async (input, init) => {
        try {
          const response = await globalThis.fetch(input, init)
          if (response.status === 403) restart()
          else if (!response.ok) fail()
          return response
        } catch (error) {
          if (!init?.signal?.aborted) fail()
          throw error
        }
      }
      const url = import.meta.env.VITE_API_URL || `${window.location.origin}/api`
      const client = createHostClient(url, observedFetch)
      teardown = cleanup
      dispatchConnection({
        type: 'connect',
        connection: {
          client,
          epoch,
          connected: false,
          restarted: false,
          subscribe,
          info: undefined,
        },
      })
      off.push(client.events.on('transportError', fail), client.events.on('writeFailed', fail))
      client.signal.addEventListener('abort', fail)
      off.push(() => client.signal.removeEventListener('abort', fail))

      const stream = client.createStream('events', { param: {}, signal: abort.signal })
      closeStream = () => stream.close()
      void stream.catch(fail)
      let latestStatus: HostInfoResult['flowService'] | undefined
      let ready = false
      const buffered: Array<HostEvent> = []
      const dispatch = (event: HostEvent) => {
        for (const subscriber of subscribers.current) {
          if (!active) break
          if (subscriber.types.has(event.type)) subscriber.listener(event, connectionEpoch)
        }
      }
      void (async () => {
        const reader = stream.readable.getReader()
        try {
          while (active) {
            const result = await reader.read()
            if (!active) break
            if (result.done) {
              fail()
              break
            }
            const event = result.value
            if (event.type === 'service:status') {
              latestStatus = event.data.status
              dispatchConnection({ type: 'status', status: event.data.status })
            }
            if (ready) dispatch(event)
            else if (buffered.length >= 2000) fail()
            else buffered.push(event)
          }
        } catch {
          fail()
        } finally {
          reader.releaseLock()
        }
      })()
      void client
        .request('info', { signal: abort.signal })
        .then((info) => {
          if (!active) return
          failures = 0
          ready = true
          dispatchConnection({
            type: 'ready',
            info: latestStatus == null ? info : { ...info, flowService: latestStatus },
          })
          for (const event of buffered) dispatch(event)
          buffered.length = 0
        })
        .catch(fail)
    }
    function stop() {
      stopped = true
      if (timer != null) clearTimeout(timer)
      teardown()
    }
    function onPageHide() {
      stop()
      dispatchConnection({ type: 'hide' })
    }
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted || restarted) return
      stop()
      stopped = false
      failures = 0
      epoch++
      connect()
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    connect()
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      stop()
    }
  }, [subscribe])

  return state == null ? null : (
    <HostConnectionContext value={state}>{children}</HostConnectionContext>
  )
}
