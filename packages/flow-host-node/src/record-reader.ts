import type { Check, InvalidInputError } from '@sozai/json'

import { readJSONColumn } from './json-column.js'
import { getFlowReporter } from './report.js'

export type StoredRow = { id: string; data: unknown }

export type RecordReader<T> = {
  read(row: StoredRow): T
  readList(rows: Array<StoredRow>): Array<T>
  unreadableIDs(rows: Array<StoredRow>): Array<string>
}

export type RecordReaderParams<T> = {
  check: Check<T>
  toError(id: string, cause: InvalidInputError): Error
}

export function createRecordReader<T>(params: RecordReaderParams<T>): RecordReader<T> {
  const { check, toError } = params
  const report = getFlowReporter('@mokei/flow-host-node')
  const reported = new Set<string>()

  return {
    read({ id, data }) {
      const result = readJSONColumn(data, check)
      if (result.ok) return result.value
      throw toError(id, result.error)
    },
    unreadableIDs(rows) {
      return rows.filter(({ data }) => !readJSONColumn(data, check).ok).map(({ id }) => id)
    },
    readList(rows) {
      return rows.flatMap(({ id, data }) => {
        const result = readJSONColumn(data, check)
        if (result.ok) return [result.value]
        if (!reported.has(id)) {
          reported.add(id)
          report('Stored record left out of a list', toError(id, result.error))
        }
        return []
      })
    },
  }
}
