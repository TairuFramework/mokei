import { createTool, type ServerConfig } from '@mokei/context-server'

import { EMIT_TOOL_NAME, WATCHED_TEXT, WATCHED_URI } from './subscriptions-fixture.ts'

export const MOKEI_SUB_SERVER_NAME = 'interop-subscriptions-mokei-fixture'
export const MOKEI_SUB_SERVER_VERSION = '1.0.0'

const EMIT_INPUT_SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const

export type MokeiSubscriptionConfigOptions = {
  emit?: () => void
}

export function createMokeiSubscriptionConfig(
  options: MokeiSubscriptionConfigOptions = {},
): ServerConfig {
  const { emit } = options
  return {
    name: MOKEI_SUB_SERVER_NAME,
    version: MOKEI_SUB_SERVER_VERSION,
    protocolVersions: ['2026-07-28'],
    resources: {
      list: [{ uri: WATCHED_URI, name: 'watched', mimeType: 'text/plain' }],
      read: ({ params }) => {
        if (params.uri !== WATCHED_URI) {
          throw new Error(`Unknown resource URI: ${params.uri}`)
        }
        return { contents: [{ uri: params.uri, mimeType: 'text/plain', text: WATCHED_TEXT }] }
      },
    },
    ...(emit != null && {
      tools: {
        [EMIT_TOOL_NAME]: createTool({
          description:
            'Emits notifications/resources/updated for the watched URI and notifications/resources/list_changed',
          inputSchema: EMIT_INPUT_SCHEMA,
          handler: () => {
            emit()
            return { content: [{ type: 'text' as const, text: 'emitted' }] }
          },
        }),
      },
    }),
  }
}
