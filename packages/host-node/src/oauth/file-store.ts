import type { StoredTokens, TokenStore } from '@mokei/http-client'

import { createJSONFileStore, type JSONFileStoreOptions } from '../json-file-store.js'

export function createFileTokenStore(path: string, options?: JSONFileStoreOptions): TokenStore {
  return createJSONFileStore<StoredTokens>(path, options)
}
