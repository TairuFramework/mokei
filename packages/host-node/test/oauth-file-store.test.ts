import { mkdir, mkdtemp, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { expect, test, vi } from 'vitest'

import { StoredValueUnreadableError } from '../src/index.js'
import { createFileTokenStore } from '../src/oauth/file-store.js'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rename: vi.fn(actual.rename) }
})

test('persists tokens to disk, owner-only, and round-trips', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mokei-oauth-'))
  const file = join(dir, 'tokens.json')
  const store = createFileTokenStore(file)
  await store.set('https://mcp.example.com/mcp', { accessToken: 'a', tokenType: 'Bearer' })

  const reopened = createFileTokenStore(file)
  expect((await reopened.get('https://mcp.example.com/mcp'))?.accessToken).toBe('a')

  if (process.platform !== 'win32') {
    const mode = (await stat(file)).mode & 0o777
    expect(mode).toBe(0o600)
  }
  JSON.parse(await readFile(file, 'utf8'))
})

test('concurrent sets for different keys do not clobber each other', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mokei-oauth-'))
  const file = join(dir, 'tokens.json')
  const store = createFileTokenStore(file)

  await Promise.all([
    store.set('https://a.example.com/mcp', { accessToken: 'a', tokenType: 'Bearer' }),
    store.set('https://b.example.com/mcp', { accessToken: 'b', tokenType: 'Bearer' }),
  ])

  expect((await store.get('https://a.example.com/mcp'))?.accessToken).toBe('a')
  expect((await store.get('https://b.example.com/mcp'))?.accessToken).toBe('b')
})

test('two independent stores sharing the same path serialize through one mutex', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mokei-oauth-'))
  const file = join(dir, 'tokens.json')
  const storeA = createFileTokenStore(file)
  const storeB = createFileTokenStore(file)

  await Promise.all([
    storeA.set('a', { accessToken: 'a', tokenType: 'Bearer' }),
    storeB.set('b', { accessToken: 'b', tokenType: 'Bearer' }),
  ])

  const reader = createFileTokenStore(file)
  expect((await reader.get('a'))?.accessToken).toBe('a')
  expect((await reader.get('b'))?.accessToken).toBe('b')
})

test.each([
  ['cut text', '{"key":{"accessToken":"do-not-show'],
  ['no text', ''],
  ['a list', '["do-not-show"]'],
])('names a file that holds %s and does not write to it', async (_name, content) => {
  const file = join(await mkdtemp(join(tmpdir(), 'mokei-oauth-')), 'tokens.json')
  await writeFile(file, content, 'utf8')
  const store = createFileTokenStore(file)
  for (const run of [
    () => store.get('key'),
    () => store.set('key', { accessToken: 'new', tokenType: 'Bearer' }),
    () => store.delete('key'),
  ]) {
    const error = await run().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(StoredValueUnreadableError)
    expect(error).toMatchObject({ message: expect.stringContaining(file), replaceable: false })
    expect(inspect(error, { depth: null })).not.toContain('do-not-show')
  }
  expect(await readFile(file, 'utf8')).toBe(content)
})

test('one entry that is not a token record leaves the others usable', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'mokei-oauth-')), 'tokens.json')
  const store = createFileTokenStore(file)
  await store.set('good', { accessToken: 'a', tokenType: 'Bearer' })
  const broken = { accessToken: 1 }
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), broken }))
  await expect(store.get('broken')).rejects.toMatchObject({
    name: 'StoredValueUnreadableError',
    replaceable: true,
  })
  await store.set('new', { accessToken: 'b', tokenType: 'Bearer', refreshToken: undefined })
  expect((await store.get('good'))?.accessToken).toBe('a')
  expect(JSON.parse(await readFile(file, 'utf8')).broken).toEqual(broken)
})

test('reading a nonexistent path returns undefined for any key (ENOENT -> {})', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mokei-oauth-'))
  const file = join(dir, 'does-not-exist.json')
  const store = createFileTokenStore(file)
  expect(await store.get('anything')).toBeUndefined()
})

test('repeated sequential ops against the same path keep working after the tail entry is reclaimed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mokei-oauth-'))
  const file = join(dir, 'tokens.json')
  const store = createFileTokenStore(file)

  await store.set('k1', { accessToken: 'first', tokenType: 'Bearer' })
  await new Promise((r) => setTimeout(r, 0))

  await store.set('k2', { accessToken: 'second', tokenType: 'Bearer' })
  expect((await store.get('k1'))?.accessToken).toBe('first')
  expect((await store.get('k2'))?.accessToken).toBe('second')

  await Promise.all([
    store.set('k3', { accessToken: 'third', tokenType: 'Bearer' }),
    store.set('k4', { accessToken: 'fourth', tokenType: 'Bearer' }),
  ])
  expect((await store.get('k3'))?.accessToken).toBe('third')
  expect((await store.get('k4'))?.accessToken).toBe('fourth')
})

test('the temp file is removed if rename fails, and the error propagates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mokei-oauth-'))
  const file = join(dir, 'tokens.json')
  const store = createFileTokenStore(file)

  vi.mocked(rename).mockImplementationOnce(async () => {
    throw new Error('simulated rename failure')
  })

  await expect(
    store.set('https://mcp.example.com/mcp', { accessToken: 'a', tokenType: 'Bearer' }),
  ).rejects.toThrow(/simulated rename failure/)

  const entries = await readdir(dir)
  const leftoverTmp = entries.filter((name) => name.endsWith('.tmp'))
  expect(leftoverTmp).toEqual([])

  await store.set('https://mcp.example.com/mcp', { accessToken: 'b', tokenType: 'Bearer' })
  expect((await store.get('https://mcp.example.com/mcp'))?.accessToken).toBe('b')
})

test('a non-ENOENT read error propagates instead of being masked as empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mokei-oauth-'))
  const dirAsFile = join(dir, 'a-directory')
  await mkdir(dirAsFile)
  const store = createFileTokenStore(dirAsFile)
  await expect(store.get('anything')).rejects.toMatchObject({
    message: expect.stringContaining(`failed to read ${dirAsFile}:`),
    cause: expect.objectContaining({ code: 'EISDIR' }),
  })
})
