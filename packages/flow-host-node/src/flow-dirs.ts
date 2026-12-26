import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { FlowDefinition } from '@sozai/flow-graph'
import { readJSON } from '@sozai/json'

export type FlowFileErrorReason = 'invalid_json' | 'unreadable'

export type FlowFileErrorParams = {
  path: string
  reason: FlowFileErrorReason
  cause: unknown
}

export class FlowFileError extends Error {
  #path: string
  #reason: FlowFileErrorReason

  constructor(params: FlowFileErrorParams) {
    const detail = params.cause instanceof Error ? params.cause.message : String(params.cause)
    super(
      `${params.reason === 'invalid_json' ? 'Invalid flow JSON' : 'Cannot read flows from'} ${params.path}: ${detail}`,
      { cause: params.cause },
    )
    this.name = 'FlowFileError'
    this.#path = params.path
    this.#reason = params.reason
  }

  get path(): string {
    return this.#path
  }

  get reason(): FlowFileErrorReason {
    return this.#reason
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type FlowDirsResult = { files: Array<string>; flows: Array<FlowDefinition> }

export async function loadFlowDirs(dirs: Array<string>): Promise<FlowDirsResult> {
  const files: Array<string> = []
  const flows: Array<FlowDefinition> = []
  for (const directory of dirs) {
    let entries: Array<string>
    try {
      entries = await readdir(directory)
    } catch (error) {
      // biome-ignore lint/style/useErrorCause: FlowFileError takes cause in its params object.
      throw new FlowFileError({ path: directory, reason: 'unreadable', cause: error })
    }
    const names = entries.filter((name) => name.endsWith('.json')).sort()
    for (const name of names) {
      const path = join(directory, name)
      let source: string
      try {
        source = await readFile(path, 'utf8')
      } catch (error) {
        // biome-ignore lint/style/useErrorCause: FlowFileError takes cause in its params object.
        throw new FlowFileError({ path, reason: 'unreadable', cause: error })
      }
      const flow = readJSON({ text: source, check: isObject })
      if (!flow.ok) {
        const cause =
          flow.error.data.problem === 'syntax'
            ? new SyntaxError('the file is not valid JSON')
            : new TypeError('the file must hold a JSON object')
        throw new FlowFileError({ path, reason: 'invalid_json', cause })
      }
      files.push(path)
      // kigu-allow unchecked-input: the published result type stays, and the host checks each flow
      flows.push(flow.value as FlowDefinition)
    }
  }
  return { files, flows }
}
