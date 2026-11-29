import type { HozonDB } from '@hozon/db'
import { logStoreDefinition } from '@hozon/store-log'
import { telemetryStoreDefinition } from '@hozon/store-telemetry'
import { type OpenLocalDatabaseParams, openLocalDatabase } from '@tejika/db'

import { traceIndexStoreDefinition } from './trace-index.js'

export const mokeiStoreDefinitions = [
  logStoreDefinition,
  telemetryStoreDefinition,
  traceIndexStoreDefinition,
]

export type MokeiDatabaseParams = {
  path?: string
  stores?: ReadonlyArray<OpenLocalDatabaseParams['stores'][number]>
}

export type MokeiDatabase = HozonDB

export function openMokeiDatabase(params: MokeiDatabaseParams = {}): Promise<MokeiDatabase> {
  return openLocalDatabase({
    app: 'mokei',
    tablePrefix: 'mokei',
    path: params.path,
    stores: [...mokeiStoreDefinitions, ...(params.stores ?? [])],
  })
}
