import type {
  ExtensionDefinition,
  ReadResourceResult,
  ServerNotification,
} from '@mokei/context-protocol'

import type { ExtensionStream, ExtensionStreamOptions } from './held-stream.js'
import type { CacheHints } from './server.js'
import type { HandlerRequest, ServerClient } from './types.js'

/** @internal */
export type ExtensionHandlerRequest = HandlerRequest<{
  client: ServerClient
  params: Record<string, unknown>
  stream(options?: ExtensionStreamOptions): ExtensionStream
}>

/** @internal */
export type ExtensionMethodHandler = (
  request: ExtensionHandlerRequest,
) => unknown | Promise<unknown>

/** @internal */
export type ResourceProvider = {
  owns(uri: string): boolean
  read(uri: string): ReadResourceResult['contents'][number]
}

/** @internal */
export type ExtensionHub = {
  notify(key: string, notification: ServerNotification): Promise<void>
}

/** @internal */
export type ServerExtension = {
  definition: ExtensionDefinition
  settings?: Record<string, unknown>
  handlers: Partial<Record<string, ExtensionMethodHandler>>
  resources?: ResourceProvider
  capabilities?: { resources?: true }
  cache?: CacheHints
  scopes?: ReadonlyArray<string>
  uncached?: ReadonlyArray<string>
  streaming?: ReadonlyArray<string>
  listen?: { filterKeys: ReadonlyArray<string> }
  attachHub?(hub: ExtensionHub): () => void
}
