import { CodedError } from '@sozai/error'

import { RunErrors } from './error-registry.js'
import type { RunRecord, RunState } from './types.js'

export type { RunRecord } from './types.js'

export type RunIndex = {
  createdAt: number
  updatedAt: number
  traceID?: string
  taskID?: string
}

export type RunStore = {
  create(record: RunRecord): Promise<void>
  get(runID: string): Promise<RunRecord | undefined>
  update(
    runID: string,
    patch: Partial<RunRecord>,
    expected: { revision: number },
  ): Promise<RunRecord>
  list(filter: {
    states?: Array<RunState>
    limit?: number
    updatedBefore?: number
  }): Promise<Array<RunRecord>>
  delete(runID: string): Promise<void>
  listTraceIDs?(): Promise<Array<string>>
  listTaskIDs?(): Promise<Array<string>>
  getIndex?(runID: string): Promise<RunIndex | undefined>
}

export type RunStoreConflictErrorParams = { message?: string }

export class RunStoreConflictError extends Error {
  constructor(params: RunStoreConflictErrorParams = {}) {
    super(params.message ?? 'Run store revision conflict')
    this.name = 'RunStoreConflictError'
  }
}

export type RunRecordUnreadableErrorParams = { runID: string; cause?: unknown }

export class RunRecordUnreadableError extends CodedError {
  constructor(params: RunRecordUnreadableErrorParams) {
    super(
      RunErrors.params('RUN_RECORD_UNREADABLE', {
        message: `Stored run cannot be read: ${params.runID}`,
        cause: params.cause,
      }),
    )
    this.name = 'RunRecordUnreadableError'
  }
}

function copy(record: RunRecord): RunRecord {
  return JSON.parse(JSON.stringify(record)) as RunRecord
}

export function createMemoryRunStore(): RunStore {
  const records = new Map<string, RunRecord>()
  return {
    async create(record) {
      if (records.has(record.runID))
        throw new RunStoreConflictError({ message: `Run already exists: ${record.runID}` })
      records.set(record.runID, copy(record))
    },
    async get(runID) {
      const record = records.get(runID)
      return record == null ? undefined : copy(record)
    },
    async update(runID, patch, expected) {
      const record = records.get(runID)
      if (record == null) throw new Error(`Run not found: ${runID}`)
      if (record.revision !== expected.revision) throw new RunStoreConflictError()
      const updated = copy({ ...record, ...patch, runID, revision: record.revision + 1 })
      records.set(runID, updated)
      return copy(updated)
    },
    async list(filter) {
      if (filter.limit != null && (!Number.isInteger(filter.limit) || filter.limit < 0)) {
        throw new RangeError('Run list limit must be a non-negative integer')
      }
      let result = [...records.values()]
      if (filter.states != null) {
        const states = new Set<RunState>(filter.states)
        result = result.filter(({ state }) => states.has(state))
      }
      if (filter.updatedBefore != null) {
        const updatedBefore = filter.updatedBefore
        result = result.filter(({ updatedAt }) => updatedAt < updatedBefore)
      }
      result.sort((left, right) => right.createdAt - left.createdAt)
      if (filter.limit != null) result = result.slice(0, filter.limit)
      return result.map(copy)
    },
    async delete(runID) {
      records.delete(runID)
    },
  }
}
