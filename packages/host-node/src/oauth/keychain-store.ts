import { join, resolve } from 'node:path'
import type { StoredTokens, TokenStore } from '@mokei/http-client'
import { getStateDir } from '@tejika/env'

import type { FileLockOptions } from '../file-lock.js'
import { createKeychainStore, type KeychainBackend } from '../keychain-store.js'
import { isStoredTokens } from './stored-tokens.js'

export const KEYCHAIN_TOKEN_SERVICE = 'mokei-oauth'

export type KeychainTokenStoreOptions = FileLockOptions & {
  service?: string
  lockPath?: string | null
  backend?: KeychainBackend
}

export function defaultKeychainLockPath(): string {
  return join(getStateDir('mokei'), 'oauth-keychain.lock')
}

const stores = new Map<string, TokenStore>()

export function createKeychainTokenStore(options: KeychainTokenStoreOptions = {}): TokenStore {
  const service = options.service ?? KEYCHAIN_TOKEN_SERVICE
  const lockPath =
    options.lockPath === null ? undefined : resolve(options.lockPath ?? defaultKeychainLockPath())
  const create = () => {
    return createKeychainStore<StoredTokens>({
      ...options,
      service,
      lockPath,
      check: isStoredTokens,
      remedy:
        service === KEYCHAIN_TOKEN_SERVICE
          ? 'Remove it with "mokei auth logout <resource> --keychain"'
          : undefined,
    })
  }
  if (options.backend != null) return create()
  const cacheKey = JSON.stringify([service, lockPath ?? null])
  let store = stores.get(cacheKey)
  if (store == null) {
    store = create()
    stores.set(cacheKey, store)
  }
  return store
}
