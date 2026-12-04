import type {
  ExtractServerTypes,
  Schema,
  ServerConfig,
  ToolDefinitions,
} from '@mokei/context-server'
import { createTool, MOKEI_VERSION } from '@mokei/context-server'
import Turndown from 'turndown'
// @ts-expect-error no types
import { gfm } from 'turndown-plugin-gfm'

export type FetchToolsOptions = {
  turndownService?: Turndown
}

export function createTurndownService(): Turndown {
  return new Turndown().use(gfm).remove(['script', 'style'])
}

export function createFetchTools(options: FetchToolsOptions = {}) {
  const turndownService = options.turndownService ?? createTurndownService()

  return {
    get_markdown: createTool({
      description: 'Fetch a URL and return its contents as markdown',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', format: 'uri', description: 'HTTP URL to fetch contents from' },
        },
        required: ['url'],
        additionalProperties: false,
      } as const satisfies Schema,
      handler: async (req) => {
        try {
          const res = await fetch(req.input.url)
          if (!res.ok) {
            return {
              content: [
                {
                  type: 'text',
                  text: `Failed to fetch with response status ${res.status}: ${res.statusText}`,
                },
              ],
              isError: true,
            }
          }

          const text = await res.text()
          const markdown = turndownService.turndown(text)

          return { content: [{ type: 'text', text: markdown }], isError: false }
        } catch (err) {
          return {
            content: [{ type: 'text', text: (err as Error).message ?? 'Unknown error' }],
            isError: true,
          }
        }
      },
    }),
  } satisfies ToolDefinitions
}

export function createFetchConfig(options: FetchToolsOptions = {}) {
  return {
    name: 'fetch',
    version: MOKEI_VERSION,
    protocolVersions: ['2026-07-28', '2025-11-25'],
    tools: createFetchTools(options),
  } as const satisfies ServerConfig
}

export type FetchServerTypes = ExtractServerTypes<ReturnType<typeof createFetchConfig>>
