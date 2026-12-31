import {
  type ContextClient,
  type ListenContribution,
  type ListPagedParams,
  listenContributionAccess,
  listPagedAccess,
  type PagedResult,
  type RequireClientExtensionParams,
  requireExtensionAccess,
} from './client.js'
import type { ContextTypes } from './types.js'

/** @internal */
export function requireClientExtension<T extends ContextTypes>(
  params: RequireClientExtensionParams<T>,
): Promise<Record<string, unknown>> {
  return requireExtensionAccess(params)
}

/** @internal */
export function listPaged<T extends ContextTypes>(
  params: ListPagedParams<T>,
): Promise<PagedResult> {
  return listPagedAccess(params)
}

/** @internal */
export function onListenNotification<T extends ContextTypes>(
  client: ContextClient<T>,
  params: ListenContribution,
): () => void {
  return listenContributionAccess(client, params)
}
