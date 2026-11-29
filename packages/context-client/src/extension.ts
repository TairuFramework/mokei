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

/** @internal Gates an extension method; throws if not enabled on the revision or not declared. */
export function requireClientExtension<T extends ContextTypes>(
  client: ContextClient<T>,
  definition: ExtensionDefinition,
  method: string,
  options?: RequestOptions,
): Promise<Record<string, unknown>> {
  return requireExtensionAccess(client, definition, method, options)
}

/** @internal Walks a paginated list with the client's pager; `cursor` set returns one page. */
export function listPaged<T extends ContextTypes>(
  client: ContextClient<T>,
  method: string,
  key: string,
  send: (params: Record<string, unknown>, options: RequestOptions) => Promise<PagedResult>,
  listParams: ListParams<Record<string, unknown>>,
): Promise<PagedResult> {
  return listPagedAccess(client, method, key, send, listParams)
}

/** @internal Contributes a listen filter key and listener; the returned function stops delivery. */
export function onListenNotification<T extends ContextTypes>(
  client: ContextClient<T>,
  params: ListenContribution,
): () => void {
  return listenContributionAccess(client, params)
}
