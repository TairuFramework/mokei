import type { StoredTokens, TokenStore } from '@mokei/http-client'

import { createJSONFileStore, type JSONFileStoreOptions } from '../json-file-store.js'
import { isStoredTokens } from './stored-tokens.js'

export function createFileTokenStore(path: string, options?: JSONFileStoreOptions): TokenStore {
  return createJSONFileStore<StoredTokens>(path, {
    ...options,
    check: isStoredTokens,
    remedy: `Remove it with "mokei auth logout <resource> --tokens ${path}"`,
  })
}
