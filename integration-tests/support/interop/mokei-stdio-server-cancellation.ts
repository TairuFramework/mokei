import { createTool } from '@mokei/context-server'
import { serveProcess } from '@mokei/context-server-node'

const HANG_DEADLINE = 5_000

const state = { started: false, aborted: false }

const noArguments = { type: 'object', properties: {}, additionalProperties: false } as const

serveProcess({
  name: 'mokei-cancellation-fixture',
  version: '1.0.0',
  protocolVersions: ['2026-07-28'],
  tools: {
    hang: createTool({
      description: 'Settles only when its handler signal aborts',
      inputSchema: noArguments,
      handler: ({ signal }) => {
        state.started = true
        return new Promise<{ content: Array<{ type: 'text'; text: string }> }>((resolve) => {
          const settle = (text: string) => resolve({ content: [{ type: 'text', text }] })
          const timer = setTimeout(() => settle('deadline'), HANG_DEADLINE)
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              state.aborted = true
              settle('aborted')
            },
            { once: true },
          )
        })
      },
    }),
    started: createTool({
      description: 'Reports whether the hang handler has begun',
      inputSchema: noArguments,
      handler: () => ({ content: [{ type: 'text', text: String(state.started) }] }),
    }),
    aborted: createTool({
      description: 'Reports whether the hang handler observed its signal abort',
      inputSchema: noArguments,
      handler: () => ({ content: [{ type: 'text', text: String(state.aborted) }] }),
    }),
  },
})
