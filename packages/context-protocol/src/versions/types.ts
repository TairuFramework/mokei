import type { Schema } from '@sozai/schema'

import type { ClientCapabilities, Implementation } from '../initialize.js'
import type { LoggingLevel } from '../logging.js'
import type { Request } from '../rpc.js'

export type ProtocolVersion = '2025-11-25' | '2026-07-28'

export type ClientRequestContext = {
  capabilities: ClientCapabilities
  clientInfo?: Implementation
  logLevel?: LoggingLevel
}

export type RequestMetaInfo = {
  protocolVersion?: string
  clientInfo?: Implementation
  clientCapabilities?: ClientCapabilities
  logLevel?: LoggingLevel
}

export type ServerResultContext = {
  serverInfo: Implementation
}

export type ProtocolDefinition = {
  version: ProtocolVersion
  requiresRequestMeta: boolean
  requiresCacheHints: boolean
  clientMethods: ReadonlySet<string>
  clientNotifications: ReadonlySet<string>
  serverMethods: ReadonlySet<string>
  inputRequestMethods: ReadonlySet<string>
  clientMessage: Schema
  serverMessage: Schema
  decorateRequest: (params: unknown, context: ClientRequestContext) => unknown
  decorateNotification: (params: unknown) => unknown
  readRequestMeta: (request: Request) => RequestMetaInfo
  wrapResult: (
    result: Record<string, unknown>,
    context: ServerResultContext,
  ) => Record<string, unknown>
}

export const INPUT_REQUEST_CAPABILITIES = {
  'sampling/createMessage': 'sampling',
  'elicitation/create': 'elicitation',
  'roots/list': 'roots',
} as const satisfies Record<string, keyof ClientCapabilities>
