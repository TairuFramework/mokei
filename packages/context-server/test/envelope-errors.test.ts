import { DirectTransports } from '@enkaku/transport'
import type { ClientMessage, ClientRequest, ServerMessage } from '@mokei/context-protocol'
import {
  ENVELOPE_VIOLATION,
  INVALID_PARAMS,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
} from '@mokei/context-protocol'
import { describe, expect, test } from 'vitest'

import { ContextServer, createPrompt, createTool } from '../src/index.js'

const REQUEST_META = {
  [META_PROTOCOL_VERSION]: '2026-07-28',
  [META_CLIENT_CAPABILITIES]: {},
}

type ResponseBody = {
  error?: { code: number; message: string; data?: unknown }
  result?: { isError?: boolean; content?: Array<{ text?: string }> }
}

async function respondTo(request: Omit<ClientRequest, 'jsonrpc' | 'id'>): Promise<ResponseBody> {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  new ContextServer({
    name: 'envelope-test',
    version: '0.0.0',
    protocolVersions: ['2026-07-28'],
    tools: {
      echo: createTool({
        description: 'Echo input',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
        handler: () => ({ content: [{ type: 'text' as const, text: 'ok' }] }),
      }),
    },
    prompts: {
      greet: createPrompt({
        description: 'Greet someone',
        argumentsSchema: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
          additionalProperties: false,
        },
        handler: () => ({ messages: [] }),
      }),
    },
    transport: transports.server,
  })
  transports.client.write({ jsonrpc: '2.0' as const, id: 1, ...request } as ClientRequest)
  const read = await transports.client.read()
  await transports.dispose()
  return read.value as unknown as ResponseBody
}

async function errorFor(
  request: Omit<ClientRequest, 'jsonrpc' | 'id'>,
): Promise<{ code: number; message: string; data?: unknown }> {
  const body = await respondTo(request)
  expect(body.error).toBeDefined()
  return body.error as { code: number; message: string; data?: unknown }
}

function isMarkedEnvelopeViolation(error: { data?: unknown }): boolean {
  return (error.data as Record<string, unknown> | undefined)?.[ENVELOPE_VIOLATION] === true
}

describe('envelope failure messages', () => {
  test('name the _meta key they are about', () => {
    expect(META_PROTOCOL_VERSION).toBe('io.modelcontextprotocol/protocolVersion')
    expect(META_CLIENT_CAPABILITIES).toBe('io.modelcontextprotocol/clientCapabilities')
    expect(INVALID_PARAMS).toBe(-32602)
  })

  test('a missing protocol version names its _meta key and marks the envelope violation', async () => {
    const error = await errorFor({ method: 'tools/list', params: {} })
    expect(error.code).toBe(INVALID_PARAMS)
    expect(error.message).toBe(`Missing "${META_PROTOCOL_VERSION}" in request _meta`)
    expect(error.data).toEqual({ [ENVELOPE_VIOLATION]: true })
  })

  test('missing client capabilities names its _meta key and marks the envelope violation', async () => {
    const error = await errorFor({
      method: 'tools/list',
      params: { _meta: { [META_PROTOCOL_VERSION]: '2026-07-28' } },
    })
    expect(error.code).toBe(INVALID_PARAMS)
    expect(error.message).toBe(`Missing "${META_CLIENT_CAPABILITIES}" in request _meta`)
    expect(error.data).toEqual({ [ENVELOPE_VIOLATION]: true })
  })
})

describe('application errors sharing INVALID_PARAMS', () => {
  test('an unknown tool stays clear of the envelope marker', async () => {
    const error = await errorFor({
      method: 'tools/call',
      params: { name: 'nope', arguments: {}, _meta: REQUEST_META },
    })
    expect(error.code).toBe(INVALID_PARAMS)
    expect(isMarkedEnvelopeViolation(error)).toBe(false)
  })

  test('a tool name mimicking a _meta key stays clear of the envelope marker', async () => {
    const error = await errorFor({
      method: 'tools/call',
      params: { name: 'io.modelcontextprotocol/x', arguments: {}, _meta: REQUEST_META },
    })
    expect(error.code).toBe(INVALID_PARAMS)
    expect(isMarkedEnvelopeViolation(error)).toBe(false)
  })

  test('an unknown prompt stays clear of the envelope marker', async () => {
    const error = await errorFor({
      method: 'prompts/get',
      params: { name: 'io.modelcontextprotocol/x', arguments: {}, _meta: REQUEST_META },
    })
    expect(error.code).toBe(INVALID_PARAMS)
    expect(isMarkedEnvelopeViolation(error)).toBe(false)
  })

  test('invalid prompt arguments stay clear of the envelope marker', async () => {
    const error = await errorFor({
      method: 'prompts/get',
      params: { name: 'greet', arguments: {}, _meta: REQUEST_META },
    })
    expect(error.code).toBe(INVALID_PARAMS)
    expect(error.message).toBe('Invalid prompt arguments')
    expect(isMarkedEnvelopeViolation(error)).toBe(false)
  })

  test('invalid tool input never becomes a JSON-RPC error at all', async () => {
    const body = await respondTo({
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: 'not-a-number' }, _meta: REQUEST_META },
    })
    expect(body.error).toBeUndefined()

    const invalid = await respondTo({
      method: 'tools/call',
      params: { name: 'echo', arguments: {}, _meta: REQUEST_META },
    })
    expect(invalid.error).toBeUndefined()
    expect(invalid.result?.isError).toBe(true)
    expect(invalid.result?.content?.[0]?.text).toBe('Invalid tool input')
  })
})
