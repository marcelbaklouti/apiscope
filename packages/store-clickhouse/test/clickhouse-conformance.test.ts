import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ClickHouseContainer, type StartedClickHouseContainer } from '@testcontainers/clickhouse'
import { runStoreConformance } from '@apiscope/collector/testing'
import { ClickHouseSpanStore } from '../src/store'

interface ClickHouseConnection {
  url: string
  username: string
  password: string
}

const externalUrl = process.env.APISCOPE_CLICKHOUSE_URL

describe.skipIf(process.env.APISCOPE_SKIP_CONTAINERS === 'true' && externalUrl === undefined)('clickhouse store', () => {
  let container: StartedClickHouseContainer | undefined
  let connection: ClickHouseConnection = { url: '', username: '', password: '' }

  beforeAll(async () => {
    if (externalUrl !== undefined) {
      connection = {
        url: externalUrl,
        username: process.env.APISCOPE_CLICKHOUSE_USER ?? 'default',
        password: process.env.APISCOPE_CLICKHOUSE_PASSWORD ?? ''
      }
      return
    }
    container = await new ClickHouseContainer('clickhouse/clickhouse-server:24.8').start()
    connection = { url: container.getHttpUrl(), username: container.getUsername(), password: container.getPassword() }
  }, 120000)

  afterAll(async () => {
    await container?.stop()
  })

  runStoreConformance(
    async () =>
      new ClickHouseSpanStore({
        url: connection.url,
        username: connection.username,
        password: connection.password,
        database: `apiscope_${Math.random().toString(36).slice(2)}`,
        syncInserts: true,
        retentionDays: null
      }),
    describe,
    it,
    expect as never
  )
})
