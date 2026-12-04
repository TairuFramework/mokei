import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock as withSozaiFileLock } from '@sozai/lock'

export type FileLockOptions = {
  staleLockMs?: number
  lockTimeoutMs?: number
}

export const DEFAULT_STALE_LOCK_MS = 60_000
export const DEFAULT_LOCK_TIMEOUT_MS = 60_000

export function resolveFileLockOptions(options?: FileLockOptions): Required<FileLockOptions> {
  return {
    staleLockMs: options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS,
    lockTimeoutMs: options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
  }
}

export async function withFileLock<T>(
  lockPath: string,
  options: Required<FileLockOptions>,
  run: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 })
  return await withSozaiFileLock(lockPath, run, {
    timeout: options.lockTimeoutMs,
    staleTimeout: options.staleLockMs,
  })
}
