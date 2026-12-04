import { createTool } from '@mokei/context-server'
import { serveProcess } from '@mokei/context-server-node'

const SLOW_MS = 5_000

const noArguments = { type: 'object', properties: {}, additionalProperties: false } as const

serveProcess({
  name: 'mokei-concurrency-fixture',
  version: '1.0.0',
  protocolVersions: ['2026-07-28'],
  tools: {
    slow: createTool({
      description: 'Returns after a long sleep',
      inputSchema: noArguments,
      handler: async () => {
        await new Promise((resolve) => setTimeout(resolve, SLOW_MS))
        return { content: [{ type: 'text' as const, text: 'slow' }] }
      },
    }),
    quick: createTool({
      description: 'Returns immediately',
      inputSchema: noArguments,
      handler: () => ({ content: [{ type: 'text' as const, text: 'quick' }] }),
    }),
  },
})
