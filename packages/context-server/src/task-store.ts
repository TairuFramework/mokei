import type {
  CallToolResult,
  ClientCapabilities,
  InputRequest,
  InputResponse,
  TaskStatus,
} from '@mokei/context-protocol'
import { CodedError } from '@sozai/error'

import { TaskErrors } from './error-registry.js'

export type JSONValue =
  null | boolean | number | string | Array<JSONValue> | { [key: string]: JSONValue }

export type TaskOwner = { issuer?: string; subject: string; scopes: Array<string> }

export type InputRecord = {
  id: number
  requests: Record<string, InputRequest>
  responses: Record<string, InputResponse>
  outcome?: 'answered' | 'withdrawn'
}

export type TaskRecord = {
  taskID: string
  revision: number
  status: TaskStatus
  statusMessage?: string
  createdAt: string
  lastUpdatedAt: string
  ttlMs: number | null
  pollIntervalMs?: number
  owner?: TaskOwner
  toolName: string
  clientCapabilities: ClientCapabilities
  requestMeta?: Record<string, JSONValue>
  resumeData?: JSONValue
  result?: CallToolResult & { resultType: 'complete' }
  error?: { code: number; message: string; data?: JSONValue }
  inputs: Array<InputRecord>
}

export type TaskStore = {
  create(record: TaskRecord): Promise<void>
  get(taskID: string): Promise<TaskRecord | undefined>
  update(
    taskID: string,
    patch: Partial<TaskRecord>,
    expected: { revision: number },
  ): Promise<TaskRecord>
  delete(taskID: string): Promise<void>
  list(filter: { status: Array<TaskStatus> }): Promise<Array<TaskRecord>>
  listUnreadableIDs?(): Promise<Array<string>>
}

export class TaskStoreConflictError extends Error {
  constructor() {
    super('Task revision conflict')
    this.name = 'TaskStoreConflictError'
  }
}

export type TaskRecordUnreadableErrorParams = { taskID: string; cause?: unknown }

export class TaskRecordUnreadableError extends CodedError {
  constructor(params: TaskRecordUnreadableErrorParams) {
    super(
      TaskErrors.params('TASK_RECORD_UNREADABLE', {
        message: `Stored task cannot be read: ${params.taskID}`,
        cause: params.cause,
      }),
    )
    this.name = 'TaskRecordUnreadableError'
  }
}

function copyRecord(record: TaskRecord): TaskRecord {
  return JSON.parse(JSON.stringify(record)) as TaskRecord
}

export function createMemoryTaskStore(): TaskStore {
  const records = new Map<string, TaskRecord>()

  return {
    async create(record) {
      if (records.has(record.taskID)) {
        throw new Error(`Task already exists: ${record.taskID}`)
      }
      records.set(record.taskID, copyRecord(record))
    },
    async get(taskID) {
      const record = records.get(taskID)
      return record === undefined ? undefined : copyRecord(record)
    },
    async update(taskID, patch, expected) {
      const record = records.get(taskID)
      if (record === undefined) {
        throw new Error(`Task not found: ${taskID}`)
      }
      if (record.revision !== expected.revision) {
        throw new TaskStoreConflictError()
      }
      const changed = copyRecord({ ...record, ...patch, taskID, revision: record.revision + 1 })
      records.set(taskID, changed)
      return copyRecord(changed)
    },
    async delete(taskID) {
      records.delete(taskID)
    },
    async list(filter) {
      return Array.from(records.values())
        .filter((record) => filter.status.includes(record.status))
        .map(copyRecord)
    },
  }
}
