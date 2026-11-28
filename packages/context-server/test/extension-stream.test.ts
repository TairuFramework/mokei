import { DirectTransports } from '@enkaku/transport'
import type {
  ClientMessage,
  ClientRequest,
  ExtensionDefinition,
  ServerMessage,
  ServerNotification,
} from '@mokei/context-protocol'
import {
  INTERNAL_ERROR,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  META_SUBSCRIPTION_ID,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { defer } from '@sozai/async'
import { afterEach, describe, expect, test } from 'vitest'

import type { ExtensionHandlerRequest, ServerExtension } from '../src/extension.js'
import type { ExtensionStream, ExtensionStreamOptions } from '../src/held-stream.js'
import { ContextServer } from '../src/server.js'

/**
 * The client message validator admits only real wire methods, so the test extension claims two
 * `2026-07-28` methods the core leaves to an extension: one declared streaming, one not.
 */
const STREAM_METHOD = 'skills/list'
const PLAIN_METHOD = 'skills/get'

const TEST_EXT: ExtensionDefinition = {
  id: 'test/stream',
  protocolVersions: new Set(['2026-07-28']),
  clientMethods: new Set([STREAM_METHOD, PLAIN_METHOD]),
  serverMethods: new Set(),
  clientDeclaration: 'none',
  listenFilterKeys: new Set(),
}

const META = { [META_PROTOCOL_VERSION]: '2026-07-28', [META_CLIENT_CAPABILITIES]: {} }
const PARAMS: Record<string, Record<string, unknown>> = {
  [STREAM_METHOD]: { _meta: META },
  [PLAIN_METHOD]: { uri: 'skill://x/SKILL.md', _meta: META },
}

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

/** Yields one macrotask, letting pending writes and handler continuations run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function frame(n: number): ServerNotification {
  return {
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: { level: 'info', data: n },
  } as ServerNotification
}

type Handler = (request: ExtensionHandlerRequest) => unknown

function serve(handlers: Partial<Record<string, Handler>>): {
  server: ContextServer
  transports: DirectTransports<ServerMessage, ClientMessage>
  send: (id: number, method?: string) => void
} {
  const transports = new DirectTransports<ServerMessage, ClientMessage>()
  cleanup.push(() => transports.dispose())
  const extension: ServerExtension = {
    definition: TEST_EXT,
    handlers,
    streaming: [STREAM_METHOD],
  }
  const server = new ContextServer({
    name: 'extension-stream-test',
    version: '1.0.0',
    protocolVersions: ['2026-07-28'],
    _registry: [TEST_EXT],
    extensions: [extension],
    transport: transports.server,
  })
  cleanup.push(() => server.dispose())
  const send = (id: number, method = STREAM_METHOD) => {
    transports.client.write({
      jsonrpc: '2.0',
      id,
      method,
      params: PARAMS[method],
    } as ClientRequest)
  }
  return { server, transports, send }
}

/** A handler that opens a stream, hands it to the test, and returns its response. */
function streamingHandler(options?: ExtensionStreamOptions): {
  handler: Handler
  opened: Promise<{ stream: ExtensionStream; request: ExtensionHandlerRequest }>
} {
  const opened = defer<{ stream: ExtensionStream; request: ExtensionHandlerRequest }>()
  const handler: Handler = (request) => {
    const stream = request.stream(options)
    opened.resolve({ stream, request })
    return stream.response
  }
  return { handler, opened: opened.promise }
}

/**
 * Holds every notification write of `server` until `release()` lets the oldest one through: a
 * consumer that drains only as fast as the test says.
 */
function gateFrames(server: ContextServer): { release: () => void; held: () => number } {
  const write = server._write.bind(server)
  const gates: Array<() => void> = []
  server._write = async (message) => {
    if ('method' in message) {
      await new Promise<void>((resolve) => gates.push(resolve))
    }
    await write(message)
  }
  return { release: () => gates.shift()?.(), held: () => gates.length }
}

async function read(transports: DirectTransports<ServerMessage, ClientMessage>) {
  // biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary message shapes
  return (await transports.client.read()).value as any
}

describe('extension request.stream()', () => {
  test('frames arrive in order, stamped with subscriptionId', async () => {
    const { handler, opened } = streamingHandler()
    const { transports, send } = serve({ [STREAM_METHOD]: handler })
    send(7)
    const writer = (await opened).stream.writable.getWriter()
    void writer.write(frame(1))
    void writer.write(frame(2))
    void writer.write(frame(3))
    for (const n of [1, 2, 3]) {
      const message = await read(transports)
      expect(message.method).toBe('notifications/message')
      expect(message.params.data).toBe(n)
      expect(message.params._meta[META_SUBSCRIPTION_ID]).toBe(7)
    }
    await writer.close()
    await read(transports)
  })

  test('close writes the terminal result after all frames', async () => {
    const { handler, opened } = streamingHandler({ result: { resultType: 'complete' } })
    const { transports, send } = serve({ [STREAM_METHOD]: handler })
    send(1)
    const writer = (await opened).stream.writable.getWriter()
    void writer.write(frame(1))
    void writer.write(frame(2))
    const closing = writer.close()
    expect((await read(transports)).params.data).toBe(1)
    expect((await read(transports)).params.data).toBe(2)
    const terminal = await read(transports)
    expect(terminal.id).toBe(1)
    // Wrapped like a core result: `resultType` as given, never a raw listen-style terminal.
    expect(terminal.result.resultType).toBe('complete')
    expect(terminal.result._meta?.[META_SUBSCRIPTION_ID]).toBeUndefined()
    await closing
  })

  test('abort before first frame returns the RPCError response', async () => {
    const { handler, opened } = streamingHandler()
    const { transports, send } = serve({ [STREAM_METHOD]: handler })
    send(2)
    const { stream } = await opened
    await settle()
    const aborting = stream.writable.abort(new RPCError({ code: -32023, message: 'Not found' }))
    const response = await read(transports)
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32023, message: 'Not found' },
    })
    await aborting
  })

  test('abort with a plain error before first frame answers INTERNAL_ERROR', async () => {
    const { handler, opened } = streamingHandler()
    const { transports, send } = serve({ [STREAM_METHOD]: handler })
    send(2)
    const { stream } = await opened
    await settle()
    const aborting = stream.writable.abort(new Error('boom'))
    const response = await read(transports)
    expect(response.id).toBe(2)
    expect(response.error.code).toBe(INTERNAL_ERROR)
    await aborting
  })

  test('abort before the handler returns answers through the handler result', async () => {
    const { transports, send } = serve({
      [STREAM_METHOD]: async (request) => {
        const stream = request.stream()
        await stream.writable.abort(new RPCError({ code: -32024, message: 'Forbidden' }))
        return stream.response
      },
    })
    send(3)
    expect(await read(transports)).toEqual({
      jsonrpc: '2.0',
      id: 3,
      error: { code: -32024, message: 'Forbidden' },
    })
  })

  test('abort after a frame ends abruptly without a terminal', async () => {
    const { handler, opened } = streamingHandler()
    const { server, transports, send } = serve({
      [STREAM_METHOD]: handler,
      [PLAIN_METHOD]: () => ({}),
    })
    send(4)
    const writer = (await opened).stream.writable.getWriter()
    void writer.write(frame(1))
    expect((await read(transports)).params.data).toBe(1)
    await settle()
    await writer.abort(new RPCError({ code: -32023, message: 'Not found' }))
    // Nothing more is written for request 4: the next message answers a later request.
    send(5, PLAIN_METHOD)
    const next = await read(transports)
    expect(next.id).toBe(5)
    await server.dispose()
    await expect(transports.client.read()).resolves.toEqual({ done: true, value: undefined })
  })

  test('client cancel aborts the handler signal and errors the writable', async () => {
    const { handler, opened } = streamingHandler()
    const { server, transports, send } = serve({ [STREAM_METHOD]: handler })
    send(6)
    const { stream, request } = await opened
    const writer = stream.writable.getWriter()
    void writer.write(frame(1))
    expect((await read(transports)).params.data).toBe(1)
    transports.client.write({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 6 },
    } as ClientMessage)
    await expect(writer.closed).rejects.toBeDefined()
    expect(request.signal.aborted).toBe(true)
    await expect(writer.write(frame(2))).rejects.toBeDefined()
    // A cancelled request answers nothing.
    await server.dispose()
    await expect(transports.client.read()).resolves.toEqual({ done: true, value: undefined })
  })

  test('a producer awaiting ready delivers every frame in order to a slow consumer', async () => {
    const maxPendingFrames = 2
    const total = maxPendingFrames * 2
    const { handler, opened } = streamingHandler({ maxPendingFrames })
    const { server, transports, send } = serve({ [STREAM_METHOD]: handler })
    const gate = gateFrames(server)
    send(8)
    const writer = (await opened).stream.writable.getWriter()
    const producing = (async () => {
      for (let n = 1; n <= total; n++) {
        await writer.ready
        void writer.write(frame(n))
      }
      await writer.close()
    })()
    // Slow consumer: one frame per release, so the producer repeatedly fills the queue and waits
    // on `ready` -- it never runs into a bound.
    let sawFull = false
    const received: Array<number> = []
    for (let n = 1; n <= total; n++) {
      await settle()
      if (writer.desiredSize !== null && writer.desiredSize <= 0) sawFull = true
      gate.release()
      received.push((await read(transports)).params.data)
    }
    expect(sawFull).toBe(true)
    expect(received).toEqual([1, 2, 3, 4])
    const terminal = await read(transports)
    expect(terminal.id).toBe(8)
    expect(terminal.error).toBeUndefined()
    await producing
  })

  test('desiredSize drops below its initial value while frames are undelivered', async () => {
    const { handler, opened } = streamingHandler({ maxPendingFrames: 2 })
    const { server, transports, send } = serve({ [STREAM_METHOD]: handler })
    const gate = gateFrames(server)
    send(9)
    const writer = (await opened).stream.writable.getWriter()
    expect(writer.desiredSize).toBe(2)
    // No frame is delivered yet: the first is in flight at the gate, the others queue behind it.
    const writes = [writer.write(frame(1)), writer.write(frame(2)), writer.write(frame(3))]
    await settle()
    expect(writer.desiredSize).toBe(-1)
    expect(gate.held()).toBe(1)
    // Queued past the bound is not a failure: draining the backlog lets the queue recover.
    for (const n of [1, 2, 3]) {
      gate.release()
      expect((await read(transports)).params.data).toBe(n)
      await settle()
    }
    await Promise.all(writes)
    expect(writer.desiredSize).toBe(2)
    await writer.close()
    expect((await read(transports)).id).toBe(9)
  })

  test('graceful dispose writes the terminal of every open stream', async () => {
    const first = streamingHandler({ result: { resultType: 'complete' } })
    const second = streamingHandler({ result: { resultType: 'complete' } })
    let calls = 0
    const { server, transports, send } = serve({
      [STREAM_METHOD]: (request) => (calls++ === 0 ? first.handler : second.handler)(request),
    })
    send(10)
    send(11)
    await first.opened
    await second.opened
    await settle()
    const disposing = server.dispose()
    const terminals = [await read(transports), await read(transports)]
    expect(terminals.map((terminal) => terminal.id).sort()).toEqual([10, 11])
    for (const terminal of terminals) expect(terminal.result.resultType).toBe('complete')
    await disposing
    const writer = (await first.opened).stream.writable.getWriter()
    await expect(writer.write(frame(1))).rejects.toBeDefined()
  })

  test('graceful dispose awaits an error answer written after the handler returned', async () => {
    const { handler, opened } = streamingHandler()
    const { server, transports, send } = serve({ [STREAM_METHOD]: handler })
    // Holds error responses until released, so the dispose below races a write in flight.
    const write = server._write.bind(server)
    const gate = defer<void>()
    server._write = async (message) => {
      if ('error' in message) await gate.promise
      await write(message)
    }
    send(13)
    const { stream } = await opened
    await settle()
    const aborting = stream.writable.abort(new RPCError({ code: -32023, message: 'Not found' }))
    await settle()
    let disposed = false
    const disposing = server.dispose().then(() => {
      disposed = true
    })
    await settle()
    expect(disposed).toBe(false)
    gate.resolve()
    expect(await read(transports)).toEqual({
      jsonrpc: '2.0',
      id: 13,
      error: { code: -32023, message: 'Not found' },
    })
    await disposing
    await aborting
  })

  test('a client cancel before the first frame answers nothing', async () => {
    const { handler, opened } = streamingHandler()
    const { server, transports, send } = serve({ [STREAM_METHOD]: handler })
    send(14)
    const { stream, request } = await opened
    await settle()
    transports.client.write({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 14 },
    } as ClientMessage)
    const writer = stream.writable.getWriter()
    await expect(writer.closed).rejects.toBeDefined()
    expect(request.signal.aborted).toBe(true)
    await server.dispose()
    await expect(transports.client.read()).resolves.toEqual({ done: true, value: undefined })
  })

  test('a failed first frame write answers the error and ends the stream', async () => {
    const { handler, opened } = streamingHandler()
    const { server, transports, send } = serve({ [STREAM_METHOD]: handler })
    const write = server._write.bind(server)
    server._write = async (message) => {
      if ('method' in message) throw new Error('write failed')
      await write(message)
    }
    send(15)
    const writer = (await opened).stream.writable.getWriter()
    await settle()
    await expect(writer.write(frame(1))).rejects.toThrow('write failed')
    const response = await read(transports)
    expect(response.id).toBe(15)
    expect(response.error).toEqual({ code: INTERNAL_ERROR, message: 'write failed' })
    await expect(writer.closed).rejects.toBeDefined()
  })

  test('stream() after the handler returned throws TypeError', async () => {
    const returned = defer<ExtensionHandlerRequest>()
    const { transports, send } = serve({
      [STREAM_METHOD]: (request) => {
        returned.resolve(request)
        return {}
      },
    })
    send(16)
    expect((await read(transports)).id).toBe(16)
    const request = await returned.promise
    expect(() => request.stream()).toThrow(
      new TypeError(`${STREAM_METHOD} cannot open its stream after its handler returned`),
    )
  })

  test('stream() after the handler threw throws TypeError', async () => {
    const returned = defer<ExtensionHandlerRequest>()
    const { transports, send } = serve({
      [STREAM_METHOD]: (request) => {
        returned.resolve(request)
        throw new RPCError({ code: -32024, message: 'Forbidden' })
      },
    })
    send(17)
    expect((await read(transports)).error.code).toBe(-32024)
    const request = await returned.promise
    expect(() => request.stream()).toThrow(TypeError)
  })

  test('stream() on an undeclared method throws TypeError', async () => {
    let thrown: unknown
    const { transports, send } = serve({
      [PLAIN_METHOD]: (request) => {
        try {
          request.stream()
        } catch (cause) {
          thrown = cause
        }
        return { skill: null }
      },
    })
    send(12, PLAIN_METHOD)
    const response = await read(transports)
    expect(response.id).toBe(12)
    expect(thrown).toBeInstanceOf(TypeError)
    expect((thrown as TypeError).message).toBe(
      `${PLAIN_METHOD} is not a streaming method of its extension`,
    )
  })
})
