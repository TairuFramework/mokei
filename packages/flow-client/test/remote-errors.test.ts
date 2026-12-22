import { Client } from '@enkaku/client'
import { type ProcedureHandlers, serve } from '@enkaku/server'
import { DirectTransports, Transport } from '@enkaku/transport'
import {
  type ClientMessage,
  HostErrors,
  type Protocol,
  protocol,
  type ServerMessage,
} from '@mokei/host-protocol'
import { isPublicError } from '@sozai/error'
import { expect, onTestFinished, test, vi } from 'vitest'

import {
  createRemoteFlowControl,
  FLOW_CONTROL_ERROR_REASONS,
  FlowControlError,
} from '../src/index.js'
import { ForeignErrors } from './error-registry.js'

function setup(
  mode: 'normal' | 'CONNECTION_LOST' | 'CONNECTION_FAILED' | 'REQUEST_TIMEOUT' = 'normal',
) {
  const pair = new DirectTransports<ServerMessage, ClientMessage>()
  const opening = Promise.withResolvers<never>()
  const reading = Promise.withResolvers<never>()
  if (mode === 'CONNECTION_LOST') vi.spyOn(pair.client, 'read').mockReturnValueOnce(reading.promise)
  const transport =
    mode === 'CONNECTION_FAILED'
      ? new Transport<ServerMessage, ClientMessage>({ stream: opening.promise })
      : pair.client
  const client = new Client<Protocol>({
    transport,
    requestTimeoutMs: mode === 'REQUEST_TIMEOUT' ? 30 : 1000,
  })
  onTestFinished(async () => {
    await client.dispose()
    await transport.dispose()
    await pair.dispose()
  })
  const request = vi.spyOn(client, 'request')
  async function check(
    expected: { code: string; reason: string; message: string; data?: unknown },
    causeReason: string,
  ) {
    const error = await get().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(FlowControlError)
    expect(error).toMatchObject({ ...expected, cause: { reason: causeReason } })
    expect(isPublicError(error)).toBe(false)
    await expect(request.mock.results[0]?.value).rejects.toBe((error as FlowControlError).cause)
  }
  function get() {
    return createRemoteFlowControl(client).runs.get('x')
  }
  function start(handler?: () => never, validate = false) {
    const handlers: Partial<ProcedureHandlers<Protocol>> = handler ? { 'runs.get': handler } : {}
    const server = serve<Protocol>({
      handlers: handlers as ProcedureHandlers<Protocol>,
      protocol: validate ? ({ info: protocol.info } as Protocol) : undefined,
      transport: pair.server,
      requireAuth: false,
    })
    onTestFinished(async () => {
      await server.dispose()
    })
  }
  return { client, start, check, get, pair, opening, reading }
}

test.each(FLOW_CONTROL_ERROR_REASONS.filter((reason) => reason !== 'DISCONNECTED'))(
  'handler %s',
  async (reason) => {
    const { start, check } = setup()
    const error = HostErrors.create(reason, { message: 'original', data: { detail: 'x' } })
    start(() => {
      throw error
    })
    await check({ code: error.code, reason, message: error.message, data: error.data }, reason)
  },
)

test.each([
  { reason: 'HANDLER_FAILED', error: new Error('hidden'), message: 'Handler execution failed' },
  {
    reason: 'RUN_NOT_FOUND',
    error: ForeignErrors.create('RUN_NOT_FOUND', { message: 'foreign' }),
    message: 'foreign',
  },
  {
    reason: 'TRACE_NOT_FOUND',
    error: HostErrors.create('TRACE_NOT_FOUND', { message: 'trace' }),
    message: 'trace',
  },
  { reason: 'NO_HANDLER', error: undefined, message: 'No handler for procedure: runs.get' },
  { reason: 'INVALID_MESSAGE', error: undefined, message: 'Invalid protocol message' },
  {
    reason: 'REQUEST_TIMEOUT',
    error: undefined,
    message: "Request 'runs.get' timed out after 30ms",
  },
])('internal $reason', async ({ reason, error, message }) => {
  const { start, check } = setup(reason === 'REQUEST_TIMEOUT' ? reason : 'normal')
  if (reason !== 'REQUEST_TIMEOUT')
    start(
      error
        ? () => {
            throw error
          }
        : undefined,
      reason === 'INVALID_MESSAGE',
    )
  await check({ code: 'MK01', reason: 'INTERNAL_ERROR', message }, reason)
})

test.each(['CONNECTION_FAILED', 'CONNECTION_LOST', 'CLIENT_CLOSED'] as const)(
  '%s',
  async (reason) => {
    const { client, check, pair, opening, reading } = setup(
      reason === 'CLIENT_CLOSED' ? 'normal' : reason,
    )
    if (reason === 'CLIENT_CLOSED') await client.dispose()
    const assertion = check(
      { code: 'MK09', reason: 'DISCONNECTED', message: 'Lost connection to the flow daemon' },
      reason,
    )
    if (reason === 'CONNECTION_FAILED') opening.reject(new Error('open'))
    if (reason === 'CONNECTION_LOST') {
      await pair.server.read()
      reading.reject(new Error('read'))
    }
    await assertion
  },
)

test.each(['RUN_NOT_FOUND', 'INTERNAL_ERROR'] as const)('does not relay %s', async (reason) => {
  const inner = setup()
  inner.start(() => {
    throw HostErrors.create(reason, { message: 'secret' })
  })
  const outer = setup()
  const received = await inner.get().catch((error: unknown) => error)
  expect(received).toBeInstanceOf(FlowControlError)
  expect(received).toMatchObject({ reason, message: 'secret' })
  outer.start(() => {
    throw received
  })
  await expect(outer.client.request('runs.get', { param: { runID: 'x' } })).rejects.toMatchObject({
    code: 'EK01',
    reason: 'HANDLER_FAILED',
    message: 'Handler execution failed',
  })
})
