import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, describe, expect, test } from 'vitest'

const directories: Array<string> = []

async function createDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'flow-dirs-'))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

describe('flow directories', () => {
  test('loads JSON files in directory order and name order', async () => {
    const { loadFlowDirs } = await import('../src/index.js')
    const root = await createDirectory()
    const first = join(root, 'first')
    const second = join(root, 'second')
    await mkdir(first)
    await mkdir(second)
    await writeFile(join(first, 'b.json'), '{"id":"b"}')
    await writeFile(join(first, 'a.json'), '{"id":"a"}')
    await writeFile(join(first, 'note.txt'), '{"id":"ignored"}')
    await writeFile(join(first, 'upper.JSON'), '{"id":"ignored-too"}')
    await writeFile(join(second, 'c.json'), '{"id":"c"}')

    await expect(loadFlowDirs([first, second])).resolves.toEqual({
      files: [join(first, 'a.json'), join(first, 'b.json'), join(second, 'c.json')],
      flows: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    })
  })

  test('accepts empty directories and names malformed JSON files', async () => {
    const { loadFlowDirs } = await import('../src/index.js')
    const root = await createDirectory()
    const empty = join(root, 'empty')
    const malformed = join(root, 'malformed')
    await mkdir(empty)
    await mkdir(malformed)
    await writeFile(join(malformed, 'broken.json'), '{')

    await expect(loadFlowDirs([empty])).resolves.toEqual({ files: [], flows: [] })
    await expect(loadFlowDirs([malformed])).rejects.toThrow(join(malformed, 'broken.json'))
  })

  test.each([
    ['cut text', '{"id":"do-not-show'],
    ['a list', '["do-not-show"]'],
    ['null', 'null'],
  ])('names a file that holds %s without its content', async (_name, content) => {
    const { FlowFileError, loadFlowDirs } = await import('../src/index.js')
    const directory = await createDirectory()
    const path = join(directory, 'flow.json')
    await writeFile(path, content)
    const error = await loadFlowDirs([directory]).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(FlowFileError)
    expect(error).toMatchObject({ path, reason: 'invalid_json' })
    expect(inspect(error, { depth: null })).not.toContain('do-not-show')
  })

  test('rejects missing directories and leaves graph validation to the host', async () => {
    const { loadFlowDirs } = await import('../src/index.js')
    const root = await createDirectory()
    const directory = join(root, 'flows')
    await mkdir(directory)
    await writeFile(join(directory, 'invalid-graph.json'), '{"notAFlow":true}')

    await expect(loadFlowDirs([join(root, 'missing')])).rejects.toThrow()
    const result = await loadFlowDirs([directory])
    expect(result.flows).toEqual([{ notAFlow: true }])
  })
})
