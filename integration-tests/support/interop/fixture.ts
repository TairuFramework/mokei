import { fromJsonSchema, McpServer } from '@modelcontextprotocol/server'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv'
import type { ProtocolVersion } from '@mokei/context-protocol'
import { createPrompt, createTool, type ServerConfig } from '@mokei/context-server'

export const SERVER_NAME = 'interop-fixture'
export const SERVER_VERSION = '1.0.0'

export const GREETING_URI = 'test://greeting'
export const GREETING_TEXT = 'Hello from the interop fixture'

export const NON_ASCII_RESOURCE_URI = 'test://notes/文書.md'

export const NON_ASCII_RESOURCE_REGISTERED_URI = 'test://notes/%E6%96%87%E6%9B%B8.md'

export const NON_ASCII_RESOURCE_TEXT = 'Notes filed under a non-ASCII URI'

export const MOKEI_RESOURCE_URIS: ReadonlyArray<string> = [GREETING_URI]
export const SDK_RESOURCE_URIS: ReadonlyArray<string> = [
  GREETING_URI,
  NON_ASCII_RESOURCE_REGISTERED_URI,
]

export const MOKEI_TOOL_NAMES: ReadonlyArray<string> = ['echo', 'sum']
export const SDK_TOOL_NAMES: ReadonlyArray<string> = ['echo', 'headerEcho', 'sum']

export const ITEM_TEMPLATE_URI = 'test://items/{id}'
export const ITEM_TEMPLATE_NAME = 'item'

const ITEM_URI_PREFIX = 'test://items/'

export function itemURI(id: string): string {
  return `${ITEM_URI_PREFIX}${id}`
}

export function itemText(id: string): string {
  return `Item ${id}`
}

export const COMPLETION_VALUES = ['Ada', 'Alan', 'Grace']

export const ECHO_INPUT_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
} as const

export const SUM_INPUT_SCHEMA = {
  type: 'object',
  properties: { a: { type: 'number' }, b: { type: 'number' } },
  required: ['a', 'b'],
  additionalProperties: false,
} as const

export const SUM_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { total: { type: 'number' } },
  required: ['total'],
  additionalProperties: false,
} as const

export const HEADER_ECHO_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    tenant: { type: 'string', 'x-mcp-header': 'Tenant' },
    limit: { type: 'integer', 'x-mcp-header': 'Limit' },
  },
  additionalProperties: false,
} as const

export const HEADER_ECHO_UNANNOTATED_SCHEMA = {
  type: 'object',
  properties: {
    tenant: { type: 'string' },
    limit: { type: 'integer' },
  },
  additionalProperties: false,
} as const

export type HeaderEchoSchema =
  | typeof HEADER_ECHO_INPUT_SCHEMA
  | typeof HEADER_ECHO_UNANNOTATED_SCHEMA

export type SDKServerOptions = {
  headerEchoSchema?: () => HeaderEchoSchema
}

export function headerEchoText(tenant: string | undefined, limit: number | undefined): string {
  return JSON.stringify({ tenant: tenant ?? null, limit: limit ?? null })
}

export const GREET_ARGUMENTS_SCHEMA = {
  type: 'object',
  properties: { name: { type: 'string' } },
  required: ['name'],
  additionalProperties: false,
} as const

export function greetingMessage(name: string): string {
  return `Greetings, ${name}!`
}

export function createMokeiConfig(
  protocolVersions: Array<ProtocolVersion> = ['2026-07-28', '2025-11-25'],
): ServerConfig {
  return {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    protocolVersions,
    tools: {
      echo: createTool({
        description: 'Echo the provided text',
        inputSchema: ECHO_INPUT_SCHEMA,
        handler: ({ input }) => ({ content: [{ type: 'text', text: input.text }] }),
      }),
      sum: createTool({
        description: 'Add two numbers',
        inputSchema: SUM_INPUT_SCHEMA,
        outputSchema: SUM_OUTPUT_SCHEMA,
        handler: ({ input }) => ({ structuredContent: { total: input.a + input.b } }),
      }),
    },
    prompts: {
      greet: createPrompt({
        description: 'Greet someone by name',
        argumentsSchema: GREET_ARGUMENTS_SCHEMA,
        handler: ({ input }) => ({
          messages: [
            { role: 'user', content: { type: 'text', text: greetingMessage(input.name) } },
          ],
        }),
      }),
    },
    resources: {
      list: [{ uri: GREETING_URI, name: 'greeting', mimeType: 'text/plain' }],
      listTemplates: [
        { uriTemplate: ITEM_TEMPLATE_URI, name: ITEM_TEMPLATE_NAME, mimeType: 'text/plain' },
      ],
      read: ({ params }) => {
        if (params.uri === GREETING_URI) {
          return { contents: [{ uri: params.uri, mimeType: 'text/plain', text: GREETING_TEXT }] }
        }
        if (!params.uri.startsWith(ITEM_URI_PREFIX)) {
          throw new Error(`Unknown resource URI: ${params.uri}`)
        }
        const id = params.uri.slice(ITEM_URI_PREFIX.length)
        return { contents: [{ uri: params.uri, mimeType: 'text/plain', text: itemText(id) }] }
      },
    },
    complete: ({ params }) => ({
      completion: {
        values: COMPLETION_VALUES.filter((value) =>
          value.toLowerCase().startsWith(params.argument.value.toLowerCase()),
        ),
        hasMore: false,
      },
    }),
  }
}

export function createSDKServer(options: SDKServerOptions = {}): McpServer {
  const validator = new AjvJsonSchemaValidator()
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, prompts: {}, resources: {} } },
  )

  server.registerTool(
    'echo',
    {
      description: 'Echo the provided text',
      inputSchema: fromJsonSchema<{ text: string }>(ECHO_INPUT_SCHEMA, validator),
    },
    ({ text }) => ({ content: [{ type: 'text', text }] }),
  )

  server.registerTool(
    'sum',
    {
      description: 'Add two numbers',
      inputSchema: fromJsonSchema<{ a: number; b: number }>(SUM_INPUT_SCHEMA, validator),
      outputSchema: fromJsonSchema<{ total: number }>(SUM_OUTPUT_SCHEMA, validator),
    },
    ({ a, b }) => ({
      content: [{ type: 'text', text: JSON.stringify({ total: a + b }) }],
      structuredContent: { total: a + b },
    }),
  )

  server.registerTool(
    'headerEcho',
    {
      description: 'Echo arguments that are mirrored into Mcp-Param-* request headers',
      inputSchema: fromJsonSchema<{ tenant?: string; limit?: number }>(
        options.headerEchoSchema?.() ?? HEADER_ECHO_INPUT_SCHEMA,
        validator,
      ),
    },
    ({ tenant, limit }) => ({ content: [{ type: 'text', text: headerEchoText(tenant, limit) }] }),
  )

  server.registerPrompt(
    'greet',
    {
      description: 'Greet someone by name',
      argsSchema: fromJsonSchema<{ name: string }>(GREET_ARGUMENTS_SCHEMA, validator),
    },
    ({ name }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: greetingMessage(name) } }],
    }),
  )

  server.registerResource('greeting', GREETING_URI, { mimeType: 'text/plain' }, (uri: URL) => ({
    contents: [{ uri: uri.href, mimeType: 'text/plain', text: GREETING_TEXT }],
  }))

  server.registerResource(
    'notes',
    NON_ASCII_RESOURCE_REGISTERED_URI,
    { mimeType: 'text/plain' },
    (uri: URL) => ({
      contents: [{ uri: uri.href, mimeType: 'text/plain', text: NON_ASCII_RESOURCE_TEXT }],
    }),
  )

  return server
}
