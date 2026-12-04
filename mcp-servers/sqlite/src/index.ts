import type { DatabaseSync } from 'node:sqlite'
import {
  createTool,
  type ExtractServerTypes,
  MOKEI_VERSION,
  type Schema,
  type ServerConfig,
  type ToolDefinitions,
} from '@mokei/context-server'

export const toolInputSchema = {
  type: 'object',
  properties: {
    sql: { type: 'string', description: 'A SQL string to compile to a prepared statement' },
    parameters: {
      type: 'object',
      additionalProperties: {
        anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
      },
      description: 'An object of parameter values',
    },
  },
  required: ['sql'],
  additionalProperties: false,
} as const satisfies Schema

export function createSQLiteTools(db: DatabaseSync) {
  return {
    sqlite_all: createTool({
      description:
        'This method executes a prepared statement and returns all results as an array of objects',
      inputSchema: toolInputSchema,
      handler: (req) => {
        const results = db.prepare(req.input.sql).all(req.input.parameters ?? {})
        return { content: [{ type: 'text', text: JSON.stringify(results) }], isError: false }
      },
    }),
    sqlite_get: createTool({
      description:
        'This method executes a prepared statement and returns the first result as an object',
      inputSchema: toolInputSchema,
      handler: (req) => {
        const result = db.prepare(req.input.sql).get(req.input.parameters ?? {})
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false }
      },
    }),
    sqlite_run: createTool({
      description:
        'This method executes a prepared statement and returns an object summarizing the resulting changes',
      inputSchema: toolInputSchema,
      handler: (req) => {
        const changes = db.prepare(req.input.sql).run(req.input.parameters ?? {})
        return { content: [{ type: 'text', text: JSON.stringify(changes) }], isError: false }
      },
    }),
  } satisfies ToolDefinitions
}

export function createSQLiteConfig(db: DatabaseSync) {
  return {
    name: 'sqlite',
    version: MOKEI_VERSION,
    protocolVersions: ['2026-07-28', '2025-11-25'],
    tools: createSQLiteTools(db),
  } satisfies ServerConfig
}

export type SQLiteServerTypes = ExtractServerTypes<ReturnType<typeof createSQLiteConfig>>
