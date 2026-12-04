import { createTool } from '@mokei/context-server'
import { serveProcess } from '@mokei/context-server-node'

const config = {
  name: 'echo',
  version: '0.0.0',
  protocolVersions: ['2026-07-28', '2025-11-25'],
  tools: {
    echo: createTool({
      description: 'Echo the given text back, optionally repeated',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          repeat: { type: 'integer', minimum: 1 },
        },
        required: ['text'],
        additionalProperties: false,
      },
      handler: (req) => {
        const { text, repeat = 1 } = req.input
        return { content: [{ type: 'text', text: text.repeat(repeat) }] }
      },
    }),
  },
}

serveProcess(config)
