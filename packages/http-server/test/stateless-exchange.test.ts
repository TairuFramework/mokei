import type { ClientMessage, ServerMessage } from '@mokei/context-protocol'
import type { ContextServer, ServerTransport } from '@mokei/context-server'
import { describe, expect, test, vi } from 'vitest'

const createSSEStreamSpy = vi.fn()

vi.mock('../src/sse-stream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sse-stream.js')>()
  return {
    ...actual,
    createSSEStream: (...args: [highWaterMark?: number]) => {
      createSSEStreamSpy(...args)
      return actual.createSSEStream(...args)
    },
  }
})

const { runStatelessExchange } = await import('../src/index.js')

describe('runStatelessExchange', () => {
  test('a write arriving after teardown does not build an orphan SSE stream', async () => {
    let transport: ServerTransport | undefined
    const fakeServer = { dispose: () => Promise.resolve() } as unknown as ContextServer

    const message = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    } as unknown as ClientMessage

    const abort = new AbortController()

    const responsePromise = runStatelessExchange({
      message,
      requestID: 1,
      createServer: (t) => {
        transport = t
        return fakeServer
      },
      replayBufferSize: 4,
      timeoutMs: 1000,
      signal: abort.signal,
    })

    expect(transport).toBeDefined()
    abort.abort()

    const response = await responsePromise
    expect(response.status).toBe(503)
    expect(createSSEStreamSpy).not.toHaveBeenCalled()

    await transport?.write({
      jsonrpc: '2.0',
      id: 1,
      result: { resultType: 'complete', tools: [] },
    } as unknown as ServerMessage)

    expect(createSSEStreamSpy).not.toHaveBeenCalled()
  })
})

describe('runStatelessExchange envelope-failure classification', () => {
  async function respondWithError(error: {
    code: number
    message: string
    data?: unknown
  }): Promise<Response> {
    const fakeServer = { dispose: () => Promise.resolve() } as unknown as ContextServer
    let transport: ServerTransport | undefined

    const responsePromise = runStatelessExchange({
      message: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      } as unknown as ClientMessage,
      requestID: 1,
      createServer: (t) => {
        transport = t
        return fakeServer
      },
      replayBufferSize: 4,
      timeoutMs: 1000,
    })

    await transport?.write({ jsonrpc: '2.0', id: 1, error } as unknown as ServerMessage)
    return await responsePromise
  }

  test('an INVALID_PARAMS error with the envelope marker is 400 regardless of wording', async () => {
    const response = await respondWithError({
      code: -32602,
      message: 'Something else entirely',
      data: { envelopeViolation: true },
    })
    expect(response.status).toBe(400)
  })

  test('an INVALID_PARAMS error without the marker is not 400, even with envelope-like wording', async () => {
    const response = await respondWithError({
      code: -32602,
      message: 'Missing "io.modelcontextprotocol/protocolVersion" in request _meta',
    })
    expect(response.status).toBe(200)
  })
})
