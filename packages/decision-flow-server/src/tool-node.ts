import { StructuredContentValidationError } from '@mokei/context-client'
import type { CallToolResult } from '@mokei/context-protocol'
import { INTERNAL_ERROR } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import type { JSONValue } from '@mokei/context-server'
import { decideNodeSchema } from '@mokei/decision-flow'
import {
  type CheckContext,
  type ExecuteContext,
  type Filter,
  type FlowIssue,
  FlowNodeFailure,
  type FlowRetryPolicy,
  type NodeKind,
  retryPolicySchema,
  type Value,
} from '@sozai/flow-graph'
import { isJSONValue, readJSON } from '@sozai/json'
import type { Schema, Validator } from '@sozai/schema'

import { callMeta } from './call-meta.js'
import type { CatalogTool, ToolCaller } from './tool-caller.js'
import { ToolNodeError } from './tool-errors.js'
import { validatorFor } from './validators.js'

export type ToolNode = {
  kind: 'tool'
  description?: string
  tool: string
  args: Record<string, Value>
  next?: string
  cases?: Array<{ when: Filter; to: string }>
  default?: string
  onError?: string
  retry?: FlowRetryPolicy
}

export type ToolSuspendData = { tool: string; taskId: string }

export type ToolResumeValue =
  | { ok: true; result: CallToolResult }
  | { ok: false; status: 'failed' | 'cancelled'; error?: JSONValue }

const definitions = decideNodeSchema.definitions

export const toolNodeSchema: Schema = {
  definitions,
  type: 'object',
  properties: {
    kind: { const: 'tool' },
    description: { type: 'string' },
    tool: { type: 'string' },
    args: { type: 'object', additionalProperties: { $ref: '#/definitions/value' } },
    next: { type: 'string' },
    cases: {
      type: 'array',
      items: {
        type: 'object',
        properties: { when: { $ref: '#/definitions/filter' }, to: { type: 'string' } },
        required: ['when', 'to'],
        additionalProperties: false,
      },
    },
    default: { type: 'string' },
    onError: { type: 'string' },
    retry: structuredClone(retryPolicySchema) as Schema,
  },
  required: ['kind', 'tool', 'args'],
  additionalProperties: false,
}

const MAX_RESULT_DEPTH = 128

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isConstant(value: Value): value is { value: JSONValue } {
  return isRecord(value) && Object.hasOwn(value, 'value')
}

function resultValue(
  result: CallToolResult,
  catalogued: CatalogTool,
  validator?: Validator<unknown>,
): JSONValue {
  if (result.isError === true)
    throw new ToolNodeError({
      code: 'tool_error',
      message: `Tool ${catalogued.id} returned an error`,
    })
  if (catalogued.outputSchema !== undefined) {
    if (result.structuredContent === undefined || validator?.(result.structuredContent).issues) {
      throw new ToolNodeError({
        code: 'tool_invalid_output',
        message: `Tool ${catalogued.id} returned invalid output`,
      })
    }
    return result.structuredContent as JSONValue
  }
  if (result.structuredContent !== undefined) return result.structuredContent as JSONValue
  const text = result.content
    .filter(
      (part): part is Extract<(typeof result.content)[number], { type: 'text' }> =>
        part.type === 'text',
    )
    .map((part) => part.text)
    .join('')
  const value = readJSON({ text, check: isJSONValue, maxDepth: MAX_RESULT_DEPTH })
  return value.ok ? value.value : text
}

function dispatchError(error: unknown): ToolNodeError {
  if (error instanceof ToolNodeError) return error
  if (error instanceof StructuredContentValidationError)
    return new ToolNodeError({ code: 'tool_invalid_output', message: error.message, cause: error })
  if (error instanceof RPCError) {
    return error.code === INTERNAL_ERROR
      ? new ToolNodeError({
          code: 'tool_call_failed',
          message: error.message,
          retryable: true,
          cause: error,
        })
      : new ToolNodeError({ code: 'tool_rejected', message: error.message, cause: error })
  }
  if (isRecord(error) && error.code === 'tool_unavailable') {
    return new ToolNodeError({
      code: 'tool_unavailable',
      message: 'Tool unavailable',
      cause: error,
    })
  }
  return new ToolNodeError({
    code: 'tool_call_failed',
    message: 'Tool call failed',
    retryable: true,
    cause: error,
  })
}

function next(node: ToolNode, ctx: ExecuteContext) {
  if (node.next !== undefined) return node.next
  return node.cases?.find((item) => ctx.evaluate(item.when))?.to ?? node.default ?? ''
}

type ReportParams = {
  code: string
  path: Array<string | number>
  message: string
  hint: string
}

export function toolKind(params: {
  caller: ToolCaller
  catalogue: Array<CatalogTool>
  depth: number
  approved?: ReadonlySet<string>
}): NodeKind<ToolNode> {
  const catalogued = new Map(params.catalogue.map((entry) => [entry.id, entry]))
  function check(node: ToolNode, ctx: CheckContext): Array<FlowIssue> {
    const issues: Array<FlowIssue> = []
    const report = ({ code, path, message, hint }: ReportParams) => {
      issues.push(ctx.issue({ code, path: ['nodes', ctx.nodeID, ...path], message, hint }))
    }
    const entry = catalogued.get(node.tool)
    if (entry === undefined) {
      report({
        code: 'unknown_tool',
        path: ['tool'],
        message: `Unknown tool ${node.tool}.`,
        hint: `Available tools: ${[...catalogued.keys()].join(', ') || '(none)'}.`,
      })
    } else {
      if (entry.outputSchema?.properties && Object.hasOwn(entry.outputSchema.properties, 'error')) {
        report({
          code: 'tool_output_reserved_field',
          path: ['tool'],
          message: 'Tool output schema declares reserved error field.',
          hint: 'Remove the top-level error property from the tool output schema.',
        })
      }
      const constantArgs = Object.entries(node.args).filter(([, value]) => isConstant(value))
      const values = Object.fromEntries(
        constantArgs.map(([key, value]) => [key, (value as { value: JSONValue }).value]),
      )
      const schema =
        constantArgs.length === Object.keys(node.args).length
          ? entry.inputSchema
          : { ...entry.inputSchema, required: [] }
      let validate: Validator<unknown> | undefined
      try {
        validate = validatorFor(schema)
      } catch (error) {
        report({
          code: 'tool_invalid_schema',
          path: ['tool'],
          message: `Tool ${node.tool} input schema does not compile: ${(error as Error).message}`,
          hint: 'Fix the tool input schema on the sibling server.',
        })
      }
      if (validate?.(values).issues) {
        report({
          code: 'tool_invalid_args',
          path: ['args'],
          message: 'Constant arguments do not match the tool input schema.',
          hint: 'Use values that match the tool input schema.',
        })
      }
    }
    const hasNext = node.next !== undefined
    const hasCases = node.cases !== undefined
    const hasDefault = node.default !== undefined
    if (hasNext === (hasCases && hasDefault) || hasCases !== hasDefault) {
      report({
        code: 'tool_invalid_targets',
        path: [],
        message: 'Tool node requires next or cases with default.',
        hint: 'Supply exactly one of next, or cases together with default.',
      })
    }
    return issues
  }

  function finish(node: ToolNode, ctx: ExecuteContext, result: CallToolResult) {
    const entry = catalogued.get(node.tool)
    if (entry === undefined)
      throw new ToolNodeError({
        code: 'tool_unavailable',
        message: `Tool unavailable: ${node.tool}`,
      })
    ctx.setResult(
      resultValue(
        result,
        entry,
        entry.outputSchema === undefined ? undefined : validatorFor(entry.outputSchema as Schema),
      ),
    )
    return { next: next(node, ctx) }
  }

  return {
    kind: 'tool',
    schema: toolNodeSchema,
    targets: (node) => [
      ...(node.next === undefined ? [] : [{ path: ['next'], id: node.next }]),
      ...(node.cases ?? []).map((item, index) => ({ path: ['cases', index, 'to'], id: item.to })),
      ...(node.default === undefined ? [] : [{ path: ['default'], id: node.default }]),
      ...(node.onError === undefined ? [] : [{ path: ['onError'], id: node.onError }]),
    ],
    resultSchema: (node) => catalogued.get(node.tool)?.outputSchema ?? {},
    retries: true,
    check,
    describeError: (error) => ({
      type: error instanceof ToolNodeError ? error.code : 'tool_call_failed',
    }),
    retryable: (error) => error instanceof ToolNodeError && error.retryable,
    async execute(node, ctx) {
      const args = Object.fromEntries(
        Object.entries(node.args).map(([key, value]) => [key, ctx.resolve(value)]),
      )
      const entry = params.caller.listTools().find((tool) => tool.id === node.tool)
      if (entry === undefined)
        throw new ToolNodeError({
          code: 'tool_unavailable',
          message: `Tool unavailable: ${node.tool}`,
        })
      if (validatorFor(entry.inputSchema)(args).issues)
        throw new ToolNodeError({
          code: 'tool_invalid_args',
          message: `Invalid arguments for ${node.tool}`,
        })
      if (!params.approved?.has(node.tool))
        throw new ToolNodeError({
          code: 'tool_not_approved',
          message: `Tool not approved: ${node.tool}`,
        })
      try {
        const outcome = await params.caller.callTool({
          id: node.tool,
          arguments: args,
          meta: callMeta({
            depth: params.depth + 1,
            key: `${ctx.runID}:${ctx.invocationID}`,
            attempt: ctx.attempt,
          }),
          signal: ctx.signal,
        })
        if ('task' in outcome)
          return {
            suspend: {
              data: { tool: node.tool, taskId: outcome.task.taskId } satisfies ToolSuspendData,
              ...(node.retry?.attemptTimeoutMs === undefined
                ? {}
                : { deadline: new Date(Date.now() + node.retry.attemptTimeoutMs).toISOString() }),
            },
          }
        return finish(node, ctx, outcome.result)
      } catch (error) {
        throw dispatchError(error)
      }
    },
    resume(node, ctx, event) {
      if (event.type === 'timeout')
        throw new ToolNodeError({
          code: 'tool_call_failed',
          message: 'Tool task timed out',
          retryable: true,
        })
      if (event.type === 'decline') throw new FlowNodeFailure({ code: 'invalid_suspend' })
      const value = event.value as ToolResumeValue
      if (value.ok) return finish(node, ctx, value.result)
      throw value.status === 'cancelled'
        ? new ToolNodeError({ code: 'tool_task_cancelled', message: 'Tool task cancelled' })
        : new ToolNodeError({ code: 'tool_task_failed', message: 'Tool task failed' })
    },
  }
}
