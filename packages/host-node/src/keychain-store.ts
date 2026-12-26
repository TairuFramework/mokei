import { resolve } from 'node:path'
import { type KeyValueStore, StoredValueUnreadableError } from '@mokei/http-client'
import { createKeyedQueue } from '@sozai/async'
import { type Check, isJSONValue, readJSON } from '@sozai/json'

import { type FileLockOptions, resolveFileLockOptions, withFileLock } from './file-lock.js'

export type KeychainBackend = {
  getPassword(service: string, account: string): Promise<string | null>
  setPassword(service: string, account: string, password: string): Promise<void>
  deletePassword(service: string, account: string): Promise<boolean>
  listAccounts(service: string): Promise<Array<string>>
}

export type KeychainStoreOptions = FileLockOptions & {
  service: string
  lockPath?: string
  backend?: KeychainBackend
}

export type StoredEntryOptions<V> = { check?: Check<V>; remedy?: string }

let defaultBackend: Promise<KeychainBackend> | undefined

export class KeychainUnavailableError extends Error {
  constructor(params: KeychainUnavailableErrorParams) {
    const { cause } = params
    super(
      `The OS keychain is not available: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
    this.name = 'KeychainUnavailableError'
  }
}

export type KeychainUnavailableErrorParams = { cause: unknown }

async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: the cause is passed through the params object
    throw new KeychainUnavailableError({ cause: error })
  }
}

function loadDefaultBackend(): Promise<KeychainBackend> {
  defaultBackend ??= guard(() => import('@napi-rs/keyring')).then(
    ({ AsyncEntry, findCredentialsAsync }): KeychainBackend => ({
      getPassword: (service, account) =>
        guard(() => new AsyncEntry(service, account).getPassword()),
      setPassword: (service, account, password) =>
        guard(() => new AsyncEntry(service, account).setPassword(password)),
      deletePassword: (service, account) =>
        guard(() => new AsyncEntry(service, account).deletePassword()),
      listAccounts: (service) =>
        guard(async () =>
          (await findCredentialsAsync(service)).map((credential) => credential.account),
        ),
    }),
  )
  defaultBackend.catch(() => {
    defaultBackend = undefined
  })
  return defaultBackend
}

const serviceQueue = createKeyedQueue<string>()

export function createKeychainStore<V>(
  options: KeychainStoreOptions & StoredEntryOptions<V>,
): KeyValueStore<V> {
  const { service } = options
  const lockPath = options.lockPath == null ? undefined : resolve(options.lockPath)
  const lockOptions = resolveFileLockOptions(options)
  const backend = (): Promise<KeychainBackend> =>
    options.backend == null ? loadDefaultBackend() : Promise.resolve(options.backend)

  async function read(key: string): Promise<V | undefined> {
    const raw = await (await backend()).getPassword(service, key)
    if (raw == null) return undefined
    const value =
      options.check == null
        ? readJSON({ text: raw, check: isJSONValue })
        : readJSON({ text: raw, check: options.check })
    if (!value.ok) {
      throw new StoredValueUnreadableError({
        place: `keychain service ${service}`,
        remedy: options.remedy,
        replaceable: true,
      })
    }
    // kigu-allow unchecked-input: the published signature lets a caller leave out the check
    return value.value as V
  }

  async function write(key: string, value: V | undefined): Promise<void> {
    const keychain = await backend()
    if (value === undefined) await keychain.deletePassword(service, key)
    else await keychain.setPassword(service, key, JSON.stringify(value))
  }

  function exclusive<T>(run: () => Promise<T>): Promise<T> {
    return serviceQueue.run(service, () =>
      lockPath == null ? run() : withFileLock(lockPath, lockOptions, run),
    )
  }

  return {
    get: read,
    set(key, value) {
      return exclusive(() => write(key, value))
    },
    delete(key) {
      return exclusive(() => write(key, undefined))
    },
    async keys() {
      return await (await backend()).listAccounts(service)
    },
    update(key, fn) {
      return exclusive(async () => {
        const current = await read(key)
        const next = await fn(current)
        if (next === current) return current
        await write(key, next)
        return next
      })
    },
  }
}
