import { McpServer } from '@modelcontextprotocol/server'

export const TOOL_COUNT = 5

export const PAGE_SIZE = 2

export function toolName(index: number): string {
  return `tool-${index}`
}

export const ALL_TOOL_NAMES: ReadonlyArray<string> = Array.from({ length: TOOL_COUNT }, (_, i) =>
  toolName(i),
)

const TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const

function encodeCursor(start: number): string {
  return Buffer.from(String(start), 'utf8').toString('base64')
}

function decodeCursor(cursor: string | undefined): number {
  if (cursor == null) {
    return 0
  }
  const start = Number.parseInt(Buffer.from(cursor, 'base64').toString('utf8'), 10)
  if (!Number.isInteger(start) || start < 0) {
    throw new Error(`Invalid pagination cursor: ${cursor}`)
  }
  return start
}

export function createSDKPaginationServer({
  paginate = true,
}: {
  paginate?: boolean
} = {}): McpServer {
  const server = new McpServer(
    { name: 'interop-pagination-fixture', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )

  server.server.setRequestHandler('tools/list', (request) => {
    if (!paginate) {
      return {
        tools: ALL_TOOL_NAMES.map((name) => ({ name, inputSchema: TOOL_INPUT_SCHEMA })),
      }
    }
    const start = decodeCursor(request.params?.cursor)
    const end = Math.min(start + PAGE_SIZE, TOOL_COUNT)
    const tools = ALL_TOOL_NAMES.slice(start, end).map((name) => ({
      name,
      inputSchema: TOOL_INPUT_SCHEMA,
    }))
    return end < TOOL_COUNT ? { tools, nextCursor: encodeCursor(end) } : { tools }
  })

  return server
}
