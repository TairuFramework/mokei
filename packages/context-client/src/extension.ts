import type { ExtensionDefinition } from '@mokei/context-protocol'
import type { RequestOptions } from '@mokei/context-rpc'

import {
  type ContextClient,
  type ListenContribution,
  listenContributionAccess,
  listPagedAccess,
  type PagedResult,
  requireExtensionAccess,
} from './client.js'
import type { ContextTypes, ListParams } from './types.js'

/**
 * Gates an extension method the way the client's own extension methods are gated: the client
 * must have enabled `definition` on a revision that carries it (else `MethodNotInRevisionError`,
 * nothing sent), and the server must have declared it (else `ExtensionNotDeclaredError`).
 * Returns the server's declared settings.
 *
 * @internal
 */
export function requireClientExtension<T extends ContextTypes>(
  client: ContextClient<T>,
  definition: ExtensionDefinition,
  method: string,
  options?: RequestOptions,
): Promise<Record<string, unknown>> {
  return requireExtensionAccess(client, definition, method, options)
}

/**
 * Walks a paginated list method with the client's own pager: every page is fetched and the
 * `key` arrays concatenated, unless `cursor` is set, in which case a single page is returned
 * verbatim. Honours `maxPages` and the client's `listMaxPages`.
 *
 * @internal
 */
export function listPaged<T extends ContextTypes>(
  client: ContextClient<T>,
  method: string,
  key: string,
  send: (params: Record<string, unknown>, options: RequestOptions) => Promise<PagedResult>,
  listParams: ListParams<Record<string, unknown>>,
): Promise<PagedResult> {
  return listPagedAccess(client, method, key, send, listParams)
}

/**
 * Contributes an extension's `subscriptions/listen` filter key and receives its notifications.
 *
 * - `filterKey: true` joins the listen filter while `enabled()` returns true; it is read each
 *   time a listen opens. Registering an enabled contribution once the client is set up opens or
 *   extends the listen, open-before-retire, as a `subscribeResource` change does.
 * - Notifications of `method` delivered on the listen stream go to `listener`.
 * - The returned function stops delivery at once; the key drops from the next listen opened.
 *
 * @internal
 */
export function onListenNotification<T extends ContextTypes>(
  client: ContextClient<T>,
  params: ListenContribution,
): () => void {
  return listenContributionAccess(client, params)
}
