import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

import { packageEntry } from '../support/packages.js'

const BANNED = [
  /^node:/,
  /^@mokei\/host-node(?:\/|$)/,
  /^@mokei\/http-client\/(?:node|oauth\/(?:file|loopback))\b/,
  /@enkaku\/node-streams/,
  /@tejika\/process/,
  /^nano-spawn$/,
]

const PORTABLE = [
  '@mokei/context-server',
  '@mokei/extension-events-client',
  '@mokei/extension-events-server',
  '@mokei/extension-skills',
  '@mokei/extension-skills-client',
  '@mokei/extension-skills-server',
  '@mokei/host',
  '@mokei/session',
]

function resolveRelative(fromFile: string, spec: string): string {
  const base = resolve(dirname(fromFile), spec)
  for (const candidate of [base, `${base}.js`, resolve(base, 'index.js')]) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`Could not resolve relative specifier "${spec}" from ${fromFile}`)
}

function reachableSpecifiers(entry: string): { specs: Set<string>; visited: number } {
  const seen = new Set<string>()
  const specs = new Set<string>()
  const stack = [entry]
  while (stack.length) {
    const file = stack.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    const src = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const m of src.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1]
      if (spec == null) {
        continue
      }
      specs.add(spec)
      if (spec.startsWith('.')) {
        stack.push(resolveRelative(file, spec))
      } else if (spec.startsWith('@mokei/') && !BANNED.some((re) => re.test(spec))) {
        stack.push(createRequire(file).resolve(spec))
      }
    }
  }
  return { specs, visited: seen.size }
}

function leaksFrom(pkg: string): Array<string> {
  const { specs, visited } = reachableSpecifiers(packageEntry(pkg))
  expect(visited).toBeGreaterThan(1)
  return [...specs].filter((spec) => BANNED.some((re) => re.test(spec)))
}

describe('RN bundle safety', () => {
  for (const pkg of PORTABLE) {
    test(`${pkg} barrel reaches no Node-only specifier`, () => {
      expect(leaksFrom(pkg)).toEqual([])
    })
  }

  test('guard detects the Node session edge', () => {
    expect(leaksFrom('@mokei/session-node')).toContain('@mokei/host-node')
  })
})
