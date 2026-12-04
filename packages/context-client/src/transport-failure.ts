import type { RPCError } from '@mokei/context-rpc'

export const TRANSPORT_FAILURE: unique symbol = Symbol.for('dev.mokei/transport-failure')

export type TransportFailureKind =
  | 'network'
  | 'timeout'
  | 'auth-required'
  | 'http'
  | 'session-expired'

export type TransportFailure = { kind: TransportFailureKind; status?: number }

export function brandTransportFailure<T extends Record<PropertyKey, unknown>>(
  data: T,
  failure: TransportFailure,
): T {
  ;(data as Record<PropertyKey, unknown>)[TRANSPORT_FAILURE] = failure
  return data
}

function readBrand(error: unknown): TransportFailure | undefined {
  const own = (error as Record<PropertyKey, unknown> | null | undefined)?.[TRANSPORT_FAILURE]
  if (own != null) {
    return own as TransportFailure
  }
  const data = (error as RPCError | null | undefined)?.data
  if (typeof data !== 'object' || data == null) {
    return undefined
  }
  return (data as Record<PropertyKey, unknown>)[TRANSPORT_FAILURE] as TransportFailure | undefined
}

export function transportFailureOf(error: unknown): TransportFailure | undefined {
  const direct = readBrand(error)
  if (direct != null) {
    return direct
  }
  return error instanceof Error ? readBrand(error.cause) : undefined
}
