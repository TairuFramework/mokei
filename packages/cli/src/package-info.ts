import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJSON } from '@sozai/json'

type PackageInfo = { version: string; description: string }

function isPackageInfo(value: unknown): value is PackageInfo {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    typeof value.version === 'string' &&
    'description' in value &&
    typeof value.description === 'string'
  )
}

function readPackageInfo(path: string): PackageInfo {
  const info = readJSON({ text: readFileSync(path, 'utf8'), check: isPackageInfo })
  if (info.ok) return info.value
  throw new Error(`Cannot read the version and description in ${path}`, { cause: info.error })
}

export const pkg = readPackageInfo(
  resolve(dirname(fileURLToPath(import.meta.url)), '../package.json'),
)
