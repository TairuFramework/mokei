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

/** @internal */
export function requireClientExtension<T extends ContextTypes>(
  client: ContextClient<T>,
  definition: ExtensionDefinition,
  method: string,
  options?: RequestOptions,
): Promise<Record<string, unknown>> {
  return requireExtensionAccess(client, definition, method, options)
}

/** @internal */
export function listPaged<T extends ContextTypes>(
  client: ContextClient<T>,
  method: string,
  key: string,
  send: (params: Record<string, unknown>, options: RequestOptions) => Promise<PagedResult>,
  listParams: ListParams<Record<string, unknown>>,
): Promise<PagedResult> {
  return listPagedAccess(client, method, key, send, listParams)
}

/** @internal */
export function onListenNotification<T extends ContextTypes>(
  client: ContextClient<T>,
  params: ListenContribution,
): () => void {
  return listenContributionAccess(client, params)
}
