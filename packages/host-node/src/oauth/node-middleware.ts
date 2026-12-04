import {
  type AuthorizationHandler,
  createOAuthMiddleware,
  type FetchMiddleware,
  type TokenStore,
} from '@mokei/http-client'

import { createFileTokenStore } from './file-store.js'
import { createKeychainTokenStore, type KeychainTokenStoreOptions } from './keychain-store.js'
import { createLoopbackAuthorizationHandler } from './loopback.js'

export type NodeOAuthOptions = {
  clientID: string
  scopes?: Array<string>
  resource?: string
  tokensPath?: string
  keychain?: boolean | KeychainTokenStoreOptions
  handler?: AuthorizationHandler
  store?: TokenStore
  timeoutMs?: number
}

const defaultHandlers = new Map<number | undefined, AuthorizationHandler>()

function defaultHandler(timeoutMs: number | undefined): AuthorizationHandler {
  let handler = defaultHandlers.get(timeoutMs)
  if (handler == null) {
    handler = createLoopbackAuthorizationHandler({ timeoutMs })
    defaultHandlers.set(timeoutMs, handler)
  }
  return handler
}

export function createNodeOAuthMiddleware(options: NodeOAuthOptions): FetchMiddleware {
  const handler = options.handler ?? defaultHandler(options.timeoutMs)
  if (options.keychain && options.tokensPath != null) {
    throw new Error('Pass either `tokensPath` or `keychain`, not both')
  }
  const store =
    options.store ??
    (options.keychain
      ? createKeychainTokenStore(options.keychain === true ? {} : options.keychain)
      : options.tokensPath
        ? createFileTokenStore(options.tokensPath)
        : undefined)

  return createOAuthMiddleware({
    clientID: options.clientID,
    scopes: options.scopes,
    resource: options.resource,
    handler,
    store,
  })
}
