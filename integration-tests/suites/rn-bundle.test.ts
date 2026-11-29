import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

import { packageEntry } from '../support/packages.js'

// Specifiers that must never be reachable from an RN-safe barrel's built import graph.
const BANNED = [
  /^node:/,
  /^@mokei\/host-node(?:\/|$)/,
  /^@mokei\/http-client\/(?:node|oauth\/(?:file|loopback))\b/,
  /@enkaku\/node-streams/,
  /@tejika\/process/,
  /^nano-spawn$/,
]

// Packages documented as React Native / Metro safe.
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

// Resolve a relative import specifier (as written in built ESM output) to a real file on disk.
// Built lib JS may reference the target extensionless or with a trailing `.js`, so try both
// plus the directory-index form before giving up.
function resolveRelative(fromFile: string, spec: string): string {
  const base = resolve(dirname(fromFile), spec)
  for (const candidate of [base, `${base}.js`, resolve(base, 'index.js')]) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`Could not resolve relative specifier "${spec}" from ${fromFile}`)
}

// Walk static imports/exports reachable from an entry, following relative and @mokei/* edges
// only (third-party and Node builtin specifiers are recorded but not followed). Package edges
// resolve from the importing file, so transitive @mokei/* dependencies need not be listed here.
function reachableSpecifiers(entry: string): { specs: Set<string>; visited: number } {
  const seen = new Set<string>()
  const specs = new Set<string>()
  const stack = [entry]
  while (stack.length) {
    const file = stack.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    // Strip only `/* */` blocks: built JS keeps JSDoc `@example` snippets containing literal
    // imports (false edges). Never strip `//` lines: a naive regex would truncate a real import
    // line containing `//` in a string, dropping an edge and making the guard pass vacuously.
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
  // Guard against a vacuous walk: the graph must span more than just the entry file.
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
