import type { ContextClient } from '@mokei/context-client'

import { ContextUnavailableError } from './errors.js'
import { type GatedSend, isLossError, runGated } from './gate.js'
import type { HostedContext } from './hosted-context.js'
import type { ReconnectController } from './reconnect.js'

export type ResourceSubscriptions = {
  desired: Set<string>
  tail: Promise<void>
}

export type SubscriptionState = {
  subscriptions: ResourceSubscriptions
  controller?: ReconnectController
}

export type OwnsContextParams = {
  key: string
  registration: HostedContext
  client: ContextClient
  generation: number | undefined
}

export type ContextSubscriptionsParams = {
  isRegistered: (key: string, registration: HostedContext) => boolean
  owns: (params: OwnsContextParams) => boolean
  stateOf: (registration: HostedContext) => SubscriptionState
  onLost: (event: { key: string; uri: string; error: Error }) => void
}

export type ChangeSubscriptionParams = {
  key: string
  registration: HostedContext
  uri: string
  signal: AbortSignal | undefined
}

export type RestoreSubscriptionsParams = {
  key: string
  registration: HostedContext
  state: SubscriptionState
  client: ContextClient
  generation: number
}

type SendSubscriptionChangeParams = {
  key: string
  registration: HostedContext
  signal: AbortSignal | undefined
  send: GatedSend<void>
}

type ResubscribeParams = {
  key: string
  registration: HostedContext
  state: SubscriptionState
  client: ContextClient
  generation: number | undefined
  uri: string
}

type DropSubscriptionParams = {
  key: string
  state: SubscriptionState
  uri: string
  error: Error
}

export function hasResourceSubscription(client: ContextClient, uri: string): boolean {
  return client.subscriptionFilter?.resourceSubscriptions?.includes(uri) === true
}

function enqueueSubscription(
  subscriptions: ResourceSubscriptions,
  task: () => Promise<void>,
): Promise<void> {
  const run = subscriptions.tail.then(task)
  subscriptions.tail = run.then(
    () => {},
    () => {},
  )
  return run
}

export class ContextSubscriptions {
  #host: ContextSubscriptionsParams

  constructor(params: ContextSubscriptionsParams) {
    this.#host = params
  }

  subscribe({ key, registration, uri, signal }: ChangeSubscriptionParams): Promise<void> {
    const { subscriptions } = this.#host.stateOf(registration)
    return enqueueSubscription(subscriptions, async () => {
      await this.#sendSubscriptionChange({
        key,
        registration,
        signal,
        send: (client, timeout) => client.subscribeResource({ uri, signal, timeout }),
      })
      if (this.#host.isRegistered(key, registration)) {
        subscriptions.desired.add(uri)
      }
    })
  }

  unsubscribe({ key, registration, uri, signal }: ChangeSubscriptionParams): Promise<void> {
    const { subscriptions } = this.#host.stateOf(registration)
    let wasDesired = subscriptions.desired.delete(uri)
    return enqueueSubscription(subscriptions, async () => {
      wasDesired = subscriptions.desired.delete(uri) || wasDesired
      try {
        await this.#sendSubscriptionChange({
          key,
          registration,
          signal,
          send: (client, timeout) => client.unsubscribeResource({ uri, signal, timeout }),
        })
      } catch (error) {
        if (wasDesired && this.#host.isRegistered(key, registration)) {
          subscriptions.desired.add(uri)
          await this.#reconcileSubscription(key, registration, uri)
        }
        throw error
      }
    })
  }

  async #sendSubscriptionChange({
    key,
    registration,
    signal,
    send,
  }: SendSubscriptionChangeParams): Promise<void> {
    if (!this.#host.isRegistered(key, registration)) {
      throw new ContextUnavailableError({
        key,
        cause: new Error(`Context ${key} was removed while the change waited`),
      })
    }
    const controller = this.#host.stateOf(registration).controller
    if (controller == null) {
      await send(registration.client, undefined)
      return
    }
    await runGated({
      key,
      registration,
      controller,
      isRegistered: () => this.#host.isRegistered(key, registration),
      options: { signal },
      request: { send },
    })
  }

  async #reconcileSubscription(
    key: string,
    registration: HostedContext,
    uri: string,
  ): Promise<void> {
    const state = this.#host.stateOf(registration)
    if (state.controller?.state === 'reconnecting') return
    const client = registration.client
    if (hasResourceSubscription(client, uri)) return
    await this.#resubscribe({
      key,
      registration,
      state,
      client,
      generation: state.controller?.generation,
      uri,
    })
  }

  async #resubscribe({
    key,
    registration,
    state,
    client,
    generation,
    uri,
  }: ResubscribeParams): Promise<boolean> {
    try {
      await client.subscribeResource({ uri })
      return this.#host.owns({ key, registration, client, generation })
    } catch (cause) {
      if (!this.#host.owns({ key, registration, client, generation })) return false
      const error = cause instanceof Error ? cause : new Error(String(cause))
      if (isLossError(cause)) {
        if (generation != null) state.controller?.lose(generation, error)
        return false
      }
      this.#dropSubscription({ key, state, uri, error })
      return true
    }
  }

  #dropSubscription({ key, state, uri, error }: DropSubscriptionParams): void {
    state.subscriptions.desired.delete(uri)
    this.#host.onLost({ key, uri, error })
  }

  restore({ key, registration, state, client, generation }: RestoreSubscriptionsParams): void {
    const { subscriptions } = state
    void enqueueSubscription(subscriptions, async () => {
      const capabilities = client.discoveredCapabilities
      const unsupported = capabilities != null && capabilities.resources?.subscribe !== true
      for (const uri of Array.from(subscriptions.desired)) {
        if (!this.#host.owns({ key, registration, client, generation })) return
        if (!subscriptions.desired.has(uri)) continue
        if (unsupported) {
          this.#dropSubscription({
            key,
            state,
            uri,
            error: new Error(`Context ${key}'s server does not support resource subscriptions`),
          })
          continue
        }
        if (!(await this.#resubscribe({ key, registration, state, client, generation, uri })))
          return
      }
    })
  }
}
