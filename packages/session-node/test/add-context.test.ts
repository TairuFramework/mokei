import { fileURLToPath } from 'node:url'
import { getMokeiLogger } from '@mokei/logger'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { NodeSession } from '../src/node-session.js'

vi.setConfig({ testTimeout: 20_000 })

const ECHO_SERVER = fileURLToPath(new URL('./fixtures/echo-server.mjs', import.meta.url))
const ELICITATION_SERVER = fileURLToPath(
  new URL('./fixtures/elicitation-server.mjs', import.meta.url),
)
const server = { command: process.execPath, args: [ECHO_SERVER] }

describe('NodeSession.addContext cleanup', () => {
  let session: NodeSession | undefined

  afterEach(async () => {
    await session?.dispose()
    session = undefined
  })

  test('emits context-added after successful stdio setup', async () => {
    session = new NodeSession()
    const onAdded = vi.fn()
    session.events.on('context-added', onAdded)

    const tools = await session.addContext({ key: 'echo', ...server })

    expect(onAdded).toHaveBeenCalledWith({ key: 'echo', tools })
  })

  test('a failing context-added listener is logged and leaves the context usable', async () => {
    const failure = new TypeError('listener failed')
    const warn = vi.spyOn(getMokeiLogger('session'), 'warn').mockImplementation(() => {})
    session = new NodeSession()
    session.events.on('context-added', () => {
      throw failure
    })
    try {
      const tools = await session.addContext({ key: 'echo', ...server })

      expect(tools.length).toBeGreaterThan(0)
      expect(session.contextHost.getContextKeys()).toEqual(['echo'])
      await vi.waitFor(() => {
        expect(warn.mock.calls.map((call: Array<unknown>) => call[1])).toEqual([
          { event: 'context-added', name: 'TypeError' },
        ])
      })
    } finally {
      warn.mockRestore()
    }
  })

  test('NodeSession addContext false leaves capability absent', async () => {
    session = new NodeSession({ elicit: true })
    await session.addContext({
      key: 'elicitation',
      command: process.execPath,
      args: [ELICITATION_SERVER],
      protocolVersion: '2025-11-25',
      elicit: false,
    })

    const result = await session.contextHost.callTool({
      key: 'elicitation',
      name: 'capabilities',
      arguments: {},
    })
    const response = JSON.parse(
      result.content[0]?.type === 'text' ? result.content[0].text : '',
    ) as Record<string, unknown>

    expect(response).not.toHaveProperty('elicitation')
  })

  test('abort during tool selection cannot alter a replacement context', async () => {
    session = new NodeSession()
    const controller = new AbortController()
    const onAdded = vi.fn()
    session.events.on('context-added', onAdded)
    let selectionEntered: () => void = () => {}
    let releaseSelection: (enabled: boolean) => void = () => {}
    const entered = new Promise<void>((resolve) => {
      selectionEntered = resolve
    })
    const selected = new Promise<boolean>((resolve) => {
      releaseSelection = resolve
    })
    const first = session.addContext({
      key: 'shared',
      ...server,
      signal: controller.signal,
      enableTools: async () => {
        selectionEntered()
        return selected
      },
    })
    await entered
    controller.abort()
    await expect(first).rejects.toThrow()

    const replacementTools = await session.addContext({ key: 'shared', ...server })
    releaseSelection(false)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(session.contextHost.getContext('shared').tools).toEqual(replacementTools)
    expect(replacementTools.every((tool) => tool.enabled)).toBe(true)
    expect(onAdded).toHaveBeenCalledTimes(1)
  })

  test.each([false, true])(
    'duplicate key leaves the pre-existing context in place with signal=%s',
    async (signal) => {
      session = new NodeSession()
      await session.addContext({ key: 'same', ...server })
      const original = session.contextHost.getContext('same').client
      const remove = vi.spyOn(session.contextHost, 'remove')

      await expect(
        session.addContext({
          key: 'same',
          ...server,
          signal: signal ? new AbortController().signal : undefined,
        }),
      ).rejects.toThrow('already exists')

      expect(session.contextHost.getContext('same').client).toBe(original)
      expect(remove).not.toHaveBeenCalledWith('same')
    },
  )

  test.each([false, true])(
    'failed setup removes its own context with signal=%s',
    async (signal) => {
      session = new NodeSession()
      vi.spyOn(session.contextHost, 'setup').mockRejectedValue(new Error('setup failed'))

      await expect(
        session.addContext({
          key: 'failed',
          ...server,
          signal: signal ? new AbortController().signal : undefined,
        }),
      ).rejects.toThrow('setup failed')

      expect(session.contextHost.getContextKeys()).not.toContain('failed')
    },
  )

  test.each([false, true])(
    'failed setup keeps a replacement context with the same key with signal=%s',
    async (signal) => {
      session = new NodeSession()
      const ours = { id: 'ours' }
      const replacement = { id: 'replacement' }
      vi.spyOn(session.contextHost, 'addLocalContext').mockResolvedValue(ours as never)
      vi.spyOn(session.contextHost, 'setup').mockRejectedValue(new Error('setup failed'))
      vi.spyOn(session.contextHost, 'getContext').mockReturnValue({ client: replacement } as never)
      const remove = vi.spyOn(session.contextHost, 'remove')

      await expect(
        session.addContext({
          key: 'reused',
          ...server,
          signal: signal ? new AbortController().signal : undefined,
        }),
      ).rejects.toThrow('setup failed')

      expect(remove).not.toHaveBeenCalledWith('reused')
    },
  )
})
