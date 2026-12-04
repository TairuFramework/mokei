import type { RequestID, ServerMessage } from '@mokei/context-protocol'
import { PROTOCOLS } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import { describe, expect, type Mock, test, vi } from 'vitest'

import { type SetupIO, SetupReader } from '../src/setup-reader.js'

function createFakeIO(frames: Array<ServerMessage>): {
  buffer: Array<ServerMessage>
  io: SetupIO
  readNextFrame: Mock
  written: Array<unknown>
} {
  let nextID = 0
  const buffer: Array<ServerMessage> = []
  const queue = [...frames]
  const written: Array<unknown> = []
  const readNextFrame = vi.fn(async (): Promise<ReadableStreamReadResult<ServerMessage>> => {
    const value = queue.shift()
    if (value == null) {
      return { done: true, value: undefined }
    }
    return { done: false, value }
  })
  const io: SetupIO = {
    allocateID: (): RequestID => nextID++,
    write: async (message) => {
      written.push(message)
    },
    takeBuffered: (matches) => {
      const index = buffer.findIndex(matches)
      if (index === -1) {
        return undefined
      }
      const [message] = buffer.splice(index, 1)
      return message
    },
    readNextFrame,
    handBackFrame: (message) => {
      buffer.push(message)
    },
  }
  return { buffer, io, readNextFrame, written }
}

const NEVER_DEADLINE = new Promise<never>(() => {})

describe('SetupReader.driveInitialize', () => {
  test('returns the negotiated revision and result for a straightforward exchange', async () => {
    const response = {
      jsonrpc: '2.0' as const,
      id: 0,
      result: {
        protocolVersion: '2025-11-25' as const,
        capabilities: {},
        serverInfo: { name: 'test-server', version: '1.0.0' },
      },
    }
    const { io, written } = createFakeIO([response as unknown as ServerMessage])
    const reader = new SetupReader({ io: io, setupTimeout: 1000 })

    const outcome = await reader.driveInitialize({
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'test-client', version: '1.0.0' },
      capabilities: {},
    })

    expect(outcome).toEqual({
      result: response.result,
      negotiatedRevision: '2025-11-25',
    })
    expect(written).toEqual([
      {
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
          protocolVersion: '2025-11-25',
        },
      },
    ])
  })

  test('finds an already-buffered match past a stray frame via predicate scan, without reading the transport', async () => {
    const stray: ServerMessage = {
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info', data: 'stray' },
    } as unknown as ServerMessage
    const response = {
      jsonrpc: '2.0' as const,
      id: 0,
      result: {
        protocolVersion: '2025-11-25' as const,
        capabilities: {},
        serverInfo: { name: 'test-server', version: '1.0.0' },
      },
    }
    const match = response as unknown as ServerMessage
    const { buffer, io, readNextFrame } = createFakeIO([])
    buffer.push(stray, match)
    const reader = new SetupReader({ io: io, setupTimeout: 1000 })

    const outcome = await reader.driveInitialize({
      protocolVersion: '2025-11-25',
      clientInfo: { name: 'test-client', version: '1.0.0' },
      capabilities: {},
    })

    expect(outcome).toEqual({ result: response.result, negotiatedRevision: '2025-11-25' })
    expect(readNextFrame).not.toHaveBeenCalled()
    expect(buffer).toEqual([stray])
  })

  test('reads past a stray frame that arrives fresh, then finds the match on the next buffer scan', async () => {
    const stray: ServerMessage = {
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level: 'info', data: 'stray' },
    } as unknown as ServerMessage
    const response = {
      jsonrpc: '2.0' as const,
      id: 0,
      result: {
        protocolVersion: '2025-11-25' as const,
        capabilities: {},
        serverInfo: { name: 'test-server', version: '1.0.0' },
      },
    }
    const { buffer, io, readNextFrame } = createFakeIO([response as unknown as ServerMessage])
    buffer.push(stray)
    const reader = new SetupReader({ io: io, setupTimeout: 1000 })

    const outcome = await Promise.race([
      reader.driveInitialize({
        protocolVersion: '2025-11-25',
        clientInfo: { name: 'test-client', version: '1.0.0' },
        capabilities: {},
      }),
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error('driveInitialize did not resolve -- infinite loop?')),
          500,
        ),
      ),
    ])

    expect(outcome).toEqual({ result: response.result, negotiatedRevision: '2025-11-25' })
    expect(readNextFrame).toHaveBeenCalledTimes(1)
    expect(buffer).toEqual([stray])
  })

  test('throws RPCError when the server answers with an error response', async () => {
    const errorResponse = {
      jsonrpc: '2.0' as const,
      id: 0,
      error: { code: -32600, message: 'boom' },
    }
    const { io } = createFakeIO([errorResponse as unknown as ServerMessage])
    const reader = new SetupReader({ io: io, setupTimeout: 1000 })

    await expect(
      reader.driveInitialize({
        protocolVersion: '2025-11-25',
        clientInfo: { name: 'test-client', version: '1.0.0' },
        capabilities: {},
      }),
    ).rejects.toThrow(RPCError)
  })

  test('rejects once the setup deadline elapses with no matching frame', async () => {
    const io: SetupIO = {
      allocateID: () => 0,
      write: async () => {},
      takeBuffered: () => undefined,
      readNextFrame: () =>
        NEVER_DEADLINE as unknown as Promise<ReadableStreamReadResult<ServerMessage>>,
      handBackFrame: () => {},
    }
    const reader = new SetupReader({ io: io, setupTimeout: 10 })

    await expect(
      reader.driveInitialize({
        protocolVersion: '2025-11-25',
        clientInfo: { name: 'test-client', version: '1.0.0' },
        capabilities: {},
      }),
    ).rejects.toThrow(/did not respond/)
  })
})

describe('SetupReader.driveDiscover', () => {
  test('returns the negotiated revision and result, decorated through the protocol', async () => {
    const protocol = PROTOCOLS['2026-07-28']
    const response = {
      jsonrpc: '2.0' as const,
      id: 0,
      result: {
        resultType: 'complete' as const,
        capabilities: {},
        supportedVersions: ['2026-07-28'],
      },
    }
    const { io, written } = createFakeIO([response as unknown as ServerMessage])
    const reader = new SetupReader({ io: io, setupTimeout: 1000 })

    const outcome = await reader.driveDiscover({
      protocol,
      clientInfo: { name: 'test-client', version: '1.0.0' },
      capabilities: {},
    })

    expect(outcome).toEqual({ result: response.result, negotiatedRevision: '2026-07-28' })
    expect(written).toHaveLength(1)
    const [sent] = written as Array<{ method: string; id: number }>
    expect(sent?.method).toBe('server/discover')
  })

  test('throws RPCError on an invalid discover result', async () => {
    const protocol = PROTOCOLS['2026-07-28']
    const response = {
      jsonrpc: '2.0' as const,
      id: 0,
      result: { resultType: 'complete' as const },
    }
    const { io } = createFakeIO([response as unknown as ServerMessage])
    const reader = new SetupReader({ io: io, setupTimeout: 1000 })

    await expect(
      reader.driveDiscover({
        protocol,
        clientInfo: { name: 'test-client', version: '1.0.0' },
        capabilities: {},
      }),
    ).rejects.toThrow(RPCError)
  })
})
