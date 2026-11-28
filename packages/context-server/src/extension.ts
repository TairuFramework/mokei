import type {
  ExtensionDefinition,
  ReadResourceResult,
  ServerNotification,
} from '@mokei/context-protocol'

import type { ExtensionStream, ExtensionStreamOptions } from './held-stream.js'
import type { CacheHints } from './server.js'
import type { HandlerRequest, ServerClient } from './types.js'

/**
 * The request an extension method handler receives.
 *
 * `stream()` holds the response open and returns a {@link ExtensionStream}; the handler then
 * returns its `response` in place of a result body. Only a method listed in the serving
 * extension's `streaming` may call it, once, before the handler returns or throws; otherwise it
 * throws a `TypeError`.
 *
 * Return `response` promptly and write frames afterwards. The response is held only once the
 * handler returns: until then the request keeps its concurrency slot, and a graceful dispose
 * waits for the handler to return, up to the RPC's disposal deadline, before writing the
 * terminal. A handler that awaits its own frames' delivery, or anything else that may never
 * settle, before returning stalls that dispose until the deadline.
 *
 * @internal
 */
export type ExtensionHandlerRequest = HandlerRequest<{
  client: ServerClient
  params: Record<string, unknown>
  stream(options?: ExtensionStreamOptions): ExtensionStream
}>

/**
 * Answers one extension client method. The returned body is wrapped and given cache hints by the
 * server like any core result.
 *
 * @internal
 */
export type ExtensionMethodHandler = (
  request: ExtensionHandlerRequest,
) => unknown | Promise<unknown>

/**
 * Serves `resources/read` for the URIs it owns, on every revision the server speaks.
 *
 * @internal
 */
export type ResourceProvider = {
  /** Must be cheap and pure: it may be called several times per request. */
  owns(uri: string): boolean
  /** Throws an `RPCError` with `INVALID_PARAMS` when the URI is owned but not found. */
  read(uri: string): ReadResourceResult['contents'][number]
}

/**
 * What an extension's {@link ServerExtension.attachHub} receives: fan-out to the `subscriptions/listen`
 * streams of the hub whose registered filter has `key: true`.
 *
 * @internal
 */
export type ExtensionHub = {
  notify(key: string, notification: ServerNotification): Promise<void>
}

/**
 * An extension served by a `ContextServer`, matched to the extension registry by
 * `definition.id`.
 *
 * - `handlers` answer the extension's client methods; a method of the definition without a
 *   handler is `METHOD_NOT_FOUND`.
 * - `resources` answers `resources/read` for the URIs it owns, ahead of the server's own handler.
 * - `resources` needs `capabilities: { resources: true }` for the server to declare `resources`.
 * - `capabilities.resources` declares `resources: {}` when the server has no `resources`, which
 *   then answers empty list pages and `Resource not found` for URIs no provider owns.
 * - `cache` and `scopes` replace the server's for the extension's requests: its methods and the
 *   `resources/read` of a URI it owns. An unset `cache` field falls back to the server's; unset
 *   `scopes` means none.
 * - `uncached` lists client methods whose results never get cache hints.
 * - `streaming` lists client methods answered over a held stream rather than one response.
 * - `listen.filterKeys` are the `subscriptions/listen` filter keys the extension adds, alongside
 *   `definition.listenFilterKeys`. A key a registry definition declares is echoed and registered
 *   only by a server configured with an extension adding it; otherwise it is dropped from both.
 * - `attachHub` is called once by each subscription hub the extension is attached to (a server
 *   creating its own hub, or `createSubscriptionHub({ extensions })`); the returned detach runs on
 *   `hub.dispose()`.
 *
 * @internal
 */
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
