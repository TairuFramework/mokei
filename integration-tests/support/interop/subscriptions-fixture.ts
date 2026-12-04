import { fromJsonSchema, McpServer } from '@modelcontextprotocol/server'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv'

export const SUB_SERVER_NAME = 'interop-subscriptions-fixture'
export const SUB_SERVER_VERSION = '1.0.0'

export const WATCHED_URI = 'test://watched'
export const WATCHED_TEXT = 'Watched resource contents'

export const EMIT_TOOL_NAME = 'emitUpdates'

const EMIT_INPUT_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const

export function createSDKSubscriptionServer(): McpServer {
  const validator = new AjvJsonSchemaValidator()
  const server = new McpServer(
    { name: SUB_SERVER_NAME, version: SUB_SERVER_VERSION },
    {
      capabilities: {
        tools: { listChanged: true },
        prompts: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
      },
    },
  )

  server.registerResource('watched', WATCHED_URI, { mimeType: 'text/plain' }, (uri: URL) => ({
    contents: [{ uri: uri.href, mimeType: 'text/plain', text: WATCHED_TEXT }],
  }))

  server.registerTool(
    EMIT_TOOL_NAME,
    {
      description:
        'Emits notifications/resources/updated for the watched URI and notifications/resources/list_changed',
      inputSchema: fromJsonSchema<Record<string, never>>(EMIT_INPUT_SCHEMA, validator),
    },
    async () => {
      await server.server.sendResourceUpdated({ uri: WATCHED_URI })
      await server.sendResourceListChanged()
      return { content: [{ type: 'text', text: 'emitted' }] }
    },
  )

  return server
}
