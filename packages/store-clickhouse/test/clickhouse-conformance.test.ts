import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { StartedClickHouseContainer } from '@testcontainers/clickhouse'
import { runStoreConformance } from '@apiscope/collector/testing'
import { ClickHouseSpanStore } from '../src/store'
import { clickHouseIsUnavailable, connectToClickHouse, uniqueDatabaseName, type ClickHouseConnection } from './connection'

describe.skipIf(clickHouseIsUnavailable)('clickhouse store', () => {
  let container: StartedClickHouseContainer | undefined
  let connection: ClickHouseConnection = { url: '', username: '', password: '' }

  beforeAll(async () => {
    ;({ connection, container } = await connectToClickHouse())
  }, 120000)

  afterAll(async () => {
    await container?.stop()
  })

  runStoreConformance(
    async () => new ClickHouseSpanStore({ ...connection, database: uniqueDatabaseName(), syncInserts: true, retentionDays: null }),
    describe,
    it,
    expect as never
  )
})
