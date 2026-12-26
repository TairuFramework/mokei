import { randomBytes } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { type KeyValueStore, StoredValueUnreadableError } from '@mokei/http-client'
import { createKeyedQueue } from '@sozai/async'
import { checkInput } from '@sozai/json'
import { readJSONFile } from '@tejika/env'

import { type FileLockOptions, resolveFileLockOptions, withFileLock } from './file-lock.js'
import type { StoredEntryOptions } from './keychain-store.js'

export type JSONFileStoreOptions = FileLockOptions

const FILE_REMEDY = 'Repair or remove the file'

const pathQueue = createKeyedQueue<string>()

function isEntries(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readAll(path: string): Promise<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = await readJSONFile(path, { default: {} })
  } catch (error) {
    if (error instanceof Error && error.cause instanceof SyntaxError) {
      // biome-ignore lint/style/useErrorCause: the parser error quotes the stored text
      throw new StoredValueUnreadableError({ place: path, remedy: FILE_REMEDY })
    }
    throw error
  }
  if (!isEntries(parsed)) {
    throw new StoredValueUnreadableError({ place: path, remedy: FILE_REMEDY })
  }
  return parsed
}

async function writeAll(path: string, data: Record<string, unknown>): Promise<void> {
  const tmp = join(dirname(path), `.${randomBytes(6).toString('hex')}.tmp`)
  await writeFile(tmp, JSON.stringify(data), { mode: 0o600 })
  try {
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export function createJSONFileStore<V>(
  path: string,
  options: JSONFileStoreOptions & StoredEntryOptions<V> = {},
): KeyValueStore<V> {
  const resolved = resolve(path)
  const lockPath = `${resolved}.lock`
  const lockOptions = resolveFileLockOptions(options)

  function readEntry(all: Record<string, unknown>, key: string): V | undefined {
    if (!Object.hasOwn(all, key)) return undefined
    const value = all[key]
    if (options.check != null && !checkInput(value, options.check).ok) {
      throw new StoredValueUnreadableError({
        place: `an entry of ${resolved}`,
        remedy: options.remedy,
        replaceable: true,
      })
    }
    // kigu-allow unchecked-input: the published signature lets a caller leave out the check
    return value as V
  }

  function write<T>(
    run: (all: Record<string, unknown>) => Promise<{ changed: boolean; result: T }>,
  ) {
    return pathQueue.run(resolved, () =>
      withFileLock(lockPath, lockOptions, async () => {
        const all = await readAll(resolved)
        const { changed, result } = await run(all)
        if (changed) await writeAll(resolved, all)
        return result
      }),
    )
  }

  return {
    async get(key) {
      return readEntry(await readAll(resolved), key)
    },
    set(key, value) {
      return write(async (all) => {
        all[key] = value
        return { changed: true, result: undefined }
      })
    },
    delete(key) {
      return write(async (all) => {
        if (!Object.hasOwn(all, key)) return { changed: false, result: undefined }
        delete all[key]
        return { changed: true, result: undefined }
      })
    },
    async keys() {
      return Object.keys(await readAll(resolved))
    },
    update(key, fn) {
      return write(async (all) => {
        const current = readEntry(all, key)
        const next = await fn(current)
        if (next === current) return { changed: false, result: current }
        if (next === undefined) delete all[key]
        else all[key] = next
        return { changed: true, result: next }
      })
    },
  }
}
