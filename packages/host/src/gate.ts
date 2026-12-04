import { type ContextClient, TaskInterruptedError, transportFailureOf } from '@mokei/context-client'
import { TransportClosedError } from '@mokei/context-rpc'

import { ContextUnavailableError } from './errors.js'
import type { HostedContext } from './hosted-context.js'
import type { ReconnectController } from './reconnect.js'

export type GatedSend<R> = (client: ContextClient, timeout: number | undefined) => Promise<R>

export type GatedRequestParams<R> = {
  key: string
  registration: HostedContext
  controller: ReconnectController
  isRegistered: () => boolean
  options: { signal?: AbortSignal; timeout?: number }
  request: { send: GatedSend<R>; toolName?: string }
}

export function isLossError(error: unknown): boolean {
  if (error instanceof TransportClosedError) return true
  const kind = transportFailureOf(error)?.kind
  return kind === 'network' || kind === 'session-expired'
}

export async function runGated<R>(params: GatedRequestParams<R>): Promise<R> {
  const { key, registration, controller, isRegistered, options, request } = params
  const { signal, timeout } = options
  const deadline = timeout == null ? Number.POSITIVE_INFINITY : Date.now() + timeout
  let retried = false
  for (;;) {
    if (signal?.aborted) throw signal.reason
    await controller.waitForGate({ signal, deadline })
    if (signal?.aborted) throw signal.reason
    if (!isRegistered()) {
      throw new ContextUnavailableError({
        key,
        cause: new Error(`Context ${key} was removed while the request waited`),
      })
    }
    if (controller.state === 'reconnecting') continue
    const client = registration.client
    const generation = controller.generation
    const readOnly =
      request.toolName != null &&
      registration.tools.find((ct) => ct.tool.name === request.toolName)?.tool.annotations
        ?.readOnlyHint === true
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new ContextUnavailableError({
        key,
        cause: new Error(`Context ${key} reconnected after the request's deadline`),
      })
    }
    try {
      return await request.send(client, timeout == null ? undefined : remaining)
    } catch (error) {
      if (!isLossError(error)) {
        throw error
      }
      controller.lose(generation, error as Error)
      if (
        retried ||
        !readOnly ||
        signal?.aborted ||
        error instanceof TaskInterruptedError ||
        controller.generation === generation ||
        deadline - Date.now() <= 0
      ) {
        throw error
      }
      retried = true
    }
  }
}
