import type { TaskRecord } from '@mokei/context-server'
import type { RunRecord } from '@mokei/flow-host'
import { flowRunSnapshotSchema } from '@mokei/host-protocol'

const RUN_STATES: ReadonlyArray<unknown> = flowRunSnapshotSchema.properties.state.enum
const TASK_STATUSES: ReadonlyArray<unknown> = [
  'working',
  'input_required',
  'completed',
  'failed',
  'cancelled',
]

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOptional(value: unknown, type: 'boolean' | 'number' | 'string'): boolean {
  return value === undefined || typeof value === type
}

function isStringList(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isContent(value: unknown): boolean {
  return Array.isArray(value) && value.every((part) => isObject(part))
}

function isTime(value: unknown): boolean {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function isRunResult(value: unknown): boolean {
  return isObject(value) && isContent(value.content) && isOptional(value.outcome, 'string')
}

function isRunError(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.type === 'string' &&
    typeof value.message === 'string' &&
    isOptional(value.code, 'string')
  )
}

export function isRunRecord(value: unknown): value is RunRecord {
  return (
    isObject(value) &&
    typeof value.runID === 'string' &&
    typeof value.revision === 'number' &&
    typeof value.label === 'string' &&
    RUN_STATES.includes(value.state) &&
    typeof value.createdAt === 'number' &&
    typeof value.updatedAt === 'number' &&
    isObject(value.plan) &&
    isStringList(value.plan.tools) &&
    isObject(value.request) &&
    typeof value.request.toolName === 'string' &&
    isObject(value.request.arguments) &&
    isOptional(value.flowID, 'string') &&
    isOptional(value.traceID, 'string') &&
    isOptional(value.digest, 'string') &&
    isOptional(value.taskID, 'string') &&
    isOptional(value.traceparent, 'string') &&
    isOptional(value.cancelRequested, 'boolean') &&
    (value.result === undefined || isRunResult(value.result)) &&
    (value.error === undefined || isRunError(value.error))
  )
}

function isTaskOwner(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.subject === 'string' &&
    isStringList(value.scopes) &&
    isOptional(value.issuer, 'string')
  )
}

function isTaskError(value: unknown): boolean {
  return isObject(value) && typeof value.code === 'number' && typeof value.message === 'string'
}

function isInputRecord(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.id === 'number' &&
    isObject(value.requests) &&
    Object.values(value.requests).every((request) => {
      return isObject(request) && typeof request.method === 'string'
    }) &&
    isObject(value.responses) &&
    Object.values(value.responses).every((response) => isObject(response)) &&
    (value.outcome === undefined || value.outcome === 'answered' || value.outcome === 'withdrawn')
  )
}

export function isTaskRecord(value: unknown): value is TaskRecord {
  return (
    isObject(value) &&
    typeof value.taskID === 'string' &&
    typeof value.revision === 'number' &&
    TASK_STATUSES.includes(value.status) &&
    isOptional(value.statusMessage, 'string') &&
    isTime(value.createdAt) &&
    isTime(value.lastUpdatedAt) &&
    (value.ttlMs === null || typeof value.ttlMs === 'number') &&
    isOptional(value.pollIntervalMs, 'number') &&
    (value.owner === undefined || isTaskOwner(value.owner)) &&
    typeof value.toolName === 'string' &&
    isObject(value.clientCapabilities) &&
    (value.requestMeta === undefined || isObject(value.requestMeta)) &&
    (value.result === undefined ? value.status !== 'completed' : isTaskResult(value.result)) &&
    (value.error === undefined ? value.status !== 'failed' : isTaskError(value.error)) &&
    Array.isArray(value.inputs) &&
    value.inputs.every((input) => isInputRecord(input))
  )
}

function isTaskResult(value: unknown): boolean {
  return isObject(value) && isContent(value.content) && isOptional(value.isError, 'boolean')
}
