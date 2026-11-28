import { DirectTransports } from '@enkaku/transport'
import type { ClientMessage, ServerMessage } from '@mokei/context-protocol'
import {
  ENVELOPE_VIOLATION,
  INVALID_PARAMS,
  INVALID_REQUEST,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  METHOD_NOT_FOUND,
  type ProtocolVersion,
  UNSUPPORTED_PROTOCOL_VERSION,
} from '@mokei/context-protocol'
import { afterEach, describe, expect, test } from 'vitest'

import { ContextServer, createTool } from '../src/index.js'

// A request that fails the wire schema is answered in JSON-RPC 2.0's stages: a malformed envelope
// is INVALID_REQUEST, a method the resolved revision does not serve is METHOD_NOT_FOUND, and a
// served method whose message does not fit its schema is INVALID_PARAMS.

type ErrorBody = { error?: { code: number; message: string; data?: unknown } }

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((dispose) => dispose()))
})

function setup(protocolVersions: Array<ProtocolVersion>) {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  new ContextServer({
    name: 'method-errors',
    version: '0.0.0',
    protocolVersions,
    tools: {
      echo: createTool({
        description: 'Echo',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: () => ({ content: [] }),
      }),
    },
    transport: transports.server,
  })
  cleanup.push(() => transports.dispose())
  let nextID = 1
  return async (frame: Record<string, unknown>): Promise<ErrorBody & { id?: unknown }> => {
    const id = nextID++
    await transports.client.write({ jsonrpc: '2.0', id, ...frame } as unknown as ClientMessage)
    const read = await transports.client.read()
    return read.value as unknown as ErrorBody & { id?: unknown }
  }
}

async function initialized20251125() {
  const send = setup(['2025-11-25', '2026-07-28'])
  const init = await send({
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    },
  })
  expect(init.error).toBeUndefined()
  return send
}

const META_2026 = {
  _meta: { [META_PROTOCOL_VERSION]: '2026-07-28', [META_CLIENT_CAPABILITIES]: {} },
}

describe('2025-11-25 session', () => {
  test.each([
    ['unknown/method', {}],
    ['events/list', {}],
    ['events/poll', { name: 'tick', arguments: {}, cursor: null }],
    ['events/stream', { name: 'tick', arguments: {}, cursor: null }],
    ['skills/list', {}],
    ['skills/get', { uri: 'skill://acme/pdf/SKILL.md' }],
  ])('%s is METHOD_NOT_FOUND', async (method, params) => {
    const send = await initialized20251125()
    const response = await send({ method, params })
    expect(response.error).toEqual({
      code: METHOD_NOT_FOUND,
      message: `Unsupported method: ${method}`,
    })
  })

  test('a served method with invalid params is INVALID_PARAMS', async () => {
    const send = await initialized20251125()
    const response = await send({ method: 'tools/call', params: { arguments: {} } })
    expect(response.error?.code).toBe(INVALID_PARAMS)
  })

  test.each([
    ['a wrong jsonrpc', { jsonrpc: '1.0', method: 'tools/list', params: {} }],
    ['array params', { method: 'tools/list', params: [] }],
    ['a non-string method', { method: 7, params: {} }],
  ])('a malformed envelope (%s) is INVALID_REQUEST', async (_, frame) => {
    const send = await initialized20251125()
    const response = await send(frame)
    expect(response.error?.code).toBe(INVALID_REQUEST)
  })
})

describe('2026-07-28', () => {
  test('an unknown method is METHOD_NOT_FOUND', async () => {
    const send = setup(['2026-07-28'])
    const response = await send({ method: 'unknown/method', params: { ...META_2026 } })
    expect(response.error).toEqual({
      code: METHOD_NOT_FOUND,
      message: 'Unsupported method: unknown/method',
    })
  })

  test('an unknown method without protocol _meta is still METHOD_NOT_FOUND', async () => {
    const send = setup(['2026-07-28'])
    const response = await send({ method: 'unknown/method', params: {} })
    expect(response.error?.code).toBe(METHOD_NOT_FOUND)
  })

  test('a served method with invalid params is INVALID_PARAMS', async () => {
    const send = setup(['2026-07-28'])
    const response = await send({ method: 'tools/call', params: { arguments: {}, ...META_2026 } })
    expect(response.error?.code).toBe(INVALID_PARAMS)
  })

  test('a served method failing its schema without protocol _meta is the envelope error', async () => {
    // `#resolveProtocol` answers first, exactly as for a schema-valid request: the HTTP
    // transport turns this marked INVALID_PARAMS into a `400`.
    const send = setup(['2026-07-28'])
    const response = await send({ method: 'tools/call', params: { arguments: {} } })
    expect(response.error).toMatchObject({
      code: INVALID_PARAMS,
      data: { [ENVELOPE_VIOLATION]: true },
    })
  })

  test.each([
    ['an object', { injected: '<script>' }],
    ['a number', 7],
  ])('a non-string protocol version (%s) is not echoed back', async (_, version) => {
    // The `_meta` of a request that failed the wire schema is unvalidated: the error names the
    // supported revisions but does not reflect a non-string value back to the peer.
    const send = setup(['2026-07-28'])
    const response = await send({
      method: 'tools/call',
      params: { _meta: { [META_PROTOCOL_VERSION]: version, [META_CLIENT_CAPABILITIES]: {} } },
    })
    expect(response.error).toEqual({
      code: UNSUPPORTED_PROTOCOL_VERSION,
      message: 'Unsupported protocol version',
      data: { supported: ['2026-07-28'] },
    })
  })

  test('a string protocol version is echoed back', async () => {
    const send = setup(['2026-07-28'])
    const response = await send({
      method: 'tools/list',
      params: { _meta: { [META_PROTOCOL_VERSION]: '2099-01-01', [META_CLIENT_CAPABILITIES]: {} } },
    })
    expect(response.error).toMatchObject({
      code: UNSUPPORTED_PROTOCOL_VERSION,
      data: { supported: ['2026-07-28'], requested: '2099-01-01' },
    })
  })

  test('a 2025-11-25-only method is METHOD_NOT_FOUND', async () => {
    const send = setup(['2026-07-28'])
    const response = await send({ method: 'logging/setLevel', params: { ...META_2026 } })
    expect(response.error?.code).toBe(METHOD_NOT_FOUND)
  })

  test('a malformed envelope is INVALID_REQUEST', async () => {
    const send = setup(['2026-07-28'])
    const response = await send({ jsonrpc: '1.0', method: 'tools/list', params: META_2026 })
    expect(response.error?.code).toBe(INVALID_REQUEST)
  })
})
