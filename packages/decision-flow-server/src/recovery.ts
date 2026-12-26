import type { CallToolResult } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import type { JSONValue, TaskManagerParams, ToolDefinitions } from '@mokei/context-server'
import type { Predictor } from '@mokei/decision-flow'
import { digestDefinition, type FlowDefinition } from '@sozai/flow-graph'

import { checkFlow } from './definition-checks.js'
import { type ResumeDataV1, startRun, terminalResult } from './driver.js'
import type { PredictorFactory } from './predictor.js'
import { definitionResolution, type FlowRegistry } from './registry.js'
import { isResumeData } from './resume-data.js'
import { cancelSibling, type ToolCaller } from './tool-caller.js'

const recoveryOnlyTool: ToolDefinitions[string] = {
  description: 'Recover a persisted decision flow',
  inputSchema: { type: 'object' },
  outputSchema: {
    type: 'object',
    properties: {
      outcome: { type: 'string' },
      output: { type: 'object' },
      error: { type: 'object' },
    },
  },
  handler: () => {
    throw new Error('Recovery-only flow tool cannot be called')
  },
}

export function recoveryToolMap(tools: ToolDefinitions): ToolDefinitions {
  return new Proxy(tools, {
    get(target, name, receiver) {
      if (typeof name === 'string' && name.startsWith('flow_') && !Object.hasOwn(target, name)) {
        return recoveryOnlyTool
      }
      return Reflect.get(target, name, receiver)
    },
  })
}

function framesMatch(
  frames: ResumeDataV1['runState']['frames'] | undefined,
  root: FlowDefinition,
  registry: FlowRegistry,
): boolean {
  if (!Array.isArray(frames) || frames.length === 0) return true
  const { lookup } = definitionResolution(root, registry)
  return frames.every((frame) => {
    const definition = lookup(frame?.flow?.id, frame?.flow?.version)
    return (
      definition !== undefined &&
      digestDefinition(definition as unknown as JSONValue) === frame?.flow?.digest
    )
  })
}

function isSibling(value: unknown): value is ResumeDataV1['siblings'][number] {
  return (
    typeof value === 'object' &&
    value !== null &&
    'tool' in value &&
    typeof value.tool === 'string' &&
    'taskId' in value &&
    typeof value.taskId === 'string'
  )
}

function readSiblings(data: unknown): ResumeDataV1['siblings'] {
  if (typeof data !== 'object' || data === null || !('siblings' in data)) return []
  return Array.isArray(data.siblings) ? data.siblings.filter((entry) => isSibling(entry)) : []
}

export async function cancelSiblings(caller: ToolCaller, data: unknown): Promise<void> {
  await Promise.all(
    readSiblings(data).map(async ({ tool, taskId }) => {
      try {
        await cancelSibling(caller, { id: tool, taskId })
      } catch (error) {
        console.error('Flow sibling cancellation failed', error)
      }
    }),
  )
}

function hasVersion(data: unknown, version: number): boolean {
  return typeof data === 'object' && data !== null && 'v' in data && data.v === version
}

export function createRecovery(params: {
  registry: FlowRegistry
  caller: ToolCaller
  predictor: Predictor | PredictorFactory
  elicitation: () => boolean
}): NonNullable<TaskManagerParams['recover']> {
  return async (record, resume) => {
    const data: unknown = record.resumeData
    const siblings = readSiblings(data)
    const cleanup = () => cancelSiblings(params.caller, data)

    if (!isResumeData(data)) {
      const message = hasVersion(data, 1)
        ? 'Flow resume data cannot be read'
        : 'Unsupported flow resume data version'
      await resume(async () => {
        await cleanup()
        throw new RPCError({ code: -32603, message })
      })
      return
    }
    const state = data.runState

    if (state.status === 'ended' || state.status === 'error' || state.status === 'aborted') {
      await resume(async (handle): Promise<CallToolResult> => {
        try {
          if (state.status === 'aborted') {
            await handle.cancel()
            return { content: [] }
          }
          const result = terminalResult(state)
          if (result === undefined) throw new Error('Invalid terminal checkpoint')
          return result
        } finally {
          await cleanup()
        }
      })
      return
    }

    let definition: FlowDefinition | undefined
    if ('definition' in data.flow) {
      definition = data.flow.definition
    } else {
      const registered = params.registry.lookup(data.flow.id)
      if (registered !== undefined && params.registry.digest(data.flow.id) === data.flow.digest)
        definition = registered
    }
    if (definition !== undefined && !framesMatch(state.frames, definition, params.registry)) {
      definition = undefined
    }
    if (definition === undefined) {
      await resume(async () => {
        await cleanup()
        throw new RPCError({ code: -32603, message: 'Flow definition changed' })
      })
      return
    }

    const checked = await checkFlow({
      definition,
      registry: params.registry,
      caller: params.caller,
      predictor: params.predictor,
      elicitation: params.elicitation(),
    })
    if (checked.issues) {
      await resume(async () => {
        await cleanup()
        throw new RPCError({
          code: -32603,
          message: 'Flow no longer valid',
          data: { formatted: checked.formatted },
        })
      })
      return
    }

    const graph = checked.graphFor({ depth: data.depth, approved: new Set(data.approved) })
    await resume((handle) => {
      const controller = new AbortController()
      const abort = () => controller.abort(handle.signal.reason)
      if (handle.signal.aborted) abort()
      else handle.signal.addEventListener('abort', abort, { once: true })
      const run =
        state.status === 'running'
          ? graph.recover({ runState: state, signal: controller.signal })
          : graph.start({ definition, signal: controller.signal })
      return startRun({
        handle,
        graph,
        run,
        resumeData: { ...data, siblings },
        caller: params.caller,
        lookup: checked.lookup,
      }).finally(() => handle.signal.removeEventListener('abort', abort))
    })
  }
}
