import { createClient, type ClickHouseClient } from '@clickhouse/client'
import type { StartedClickHouseContainer } from '@testcontainers/clickhouse'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { ClickHouseSpanStore, type ClickHouseStoreOptions } from '../src/store'
import { clickHouseIsUnavailable, connectToClickHouse, uniqueDatabaseName, type ClickHouseConnection } from './connection'
import { schemaStatementsOfVersion021 } from './schema-0.2.1'

const dayMs = 24 * 60 * 60 * 1000

function span(overrides: Partial<RequestSpan>): RequestSpan {
  return {
    id: crypto.randomUUID(),
    traceId: 'trace',
    method: 'GET',
    routePattern: '/users/:id',
    actualPath: '/users/1',
    statusCode: 200,
    timing: { start: Date.now(), ttfb: null, duration: 10 },
    framework: 'express',
    runtime: 'node',
    ...overrides
  }
}

function dbChild(id: string, parentSpanId: string, rowCount: number | null = 1): ChildSpan {
  return {
    id,
    parentSpanId,
    traceId: 'trace',
    kind: 'db',
    system: 'postgresql',
    statement: 'SELECT 1',
    operation: 'SELECT',
    target: null,
    rowCount,
    timing: { start: Date.now(), ttfb: null, duration: 1 }
  }
}

function startingAt(id: string, start: number): RequestSpan {
  return span({ id, timing: { start, ttfb: null, duration: 1 } })
}

describe.skipIf(clickHouseIsUnavailable)('clickhouse store hardening', () => {
  let container: StartedClickHouseContainer | undefined
  let connection: ClickHouseConnection = { url: '', username: '', password: '' }
  let client: ClickHouseClient

  beforeAll(async () => {
    ;({ connection, container } = await connectToClickHouse())
    client = createClient(connection)
  }, 120000)

  afterAll(async () => {
    await client.close()
    await container?.stop()
  })

  async function openStore(database: string, options: Partial<ClickHouseStoreOptions> = {}): Promise<ClickHouseSpanStore> {
    const store = new ClickHouseSpanStore({ ...connection, database, syncInserts: true, ...options })
    await store.init()
    return store
  }

  async function select<Row>(query: string): Promise<Row[]> {
    return (await (await client.query({ query, format: 'JSONEachRow' })).json()) as Row[]
  }

  async function partitionCount(database: string, table: string): Promise<number> {
    const [row] = await select<{ partitions: string }>(
      `SELECT uniqExact(partition) AS partitions FROM system.parts WHERE active AND database = '${database}' AND table = '${table}'`
    )
    return Number(row?.partitions)
  }

  async function tableDefinition(database: string, table: string): Promise<string> {
    const [row] = await select<{ definition: string }>(
      `SELECT create_table_query AS definition FROM system.tables WHERE database = '${database}' AND name = '${table}'`
    )
    return row?.definition ?? ''
  }

  it('stores any spread of start times in one partition of a new table', async () => {
    const database = uniqueDatabaseName()
    const store = await openStore(database, { retentionDays: 30 })
    const spans = Array.from({ length: 300 }, (unused, index) => startingAt(`spread-${index}`, Date.now() - index * 40 * dayMs))
    await store.insertBatch('demo', { spans, childSpans: spans.map((parent) => ({ ...dbChild(`child-of-${parent.id}`, parent.id), timing: parent.timing })) })
    expect(await store.recentSpans(300)).toHaveLength(300)
    expect(await partitionCount(database, 'spans')).toBe(1)
    expect(await partitionCount(database, 'child_spans')).toBe(1)
    for (const table of ['spans', 'child_spans']) {
      expect(await tableDefinition(database, table)).toContain('TTL toDate(inserted_at) + toIntervalDay(30)')
    }
    await store.close()
  })

  it('never anchors the newest window on a start time in the future', async () => {
    const store = await openStore(uniqueDatabaseName())
    await store.insertBatch('demo', { spans: [startingAt('forged', Date.now() + 4000 * dayMs), startingAt('genuine', Date.now())], childSpans: [] })
    expect((await store.recentSpans(10)).map((entry) => entry.id)).toEqual(['genuine'])
    expect((await store.searchSpans({ method: 'GET' }, 1)).map((entry) => entry.id)).toEqual(['genuine'])
    await store.close()
  })

  it('returns one row for an id that was stored thousands of times', async () => {
    const store = await openStore(uniqueDatabaseName())
    const repeated = startingAt('repeated', Date.now())
    await store.insertBatch('demo', {
      spans: [startingAt('older', Date.now() - 1000), ...Array.from({ length: 2000 }, () => repeated)],
      childSpans: Array.from({ length: 5000 }, () => dbChild('same-child', 'repeated'))
    })
    expect((await store.recentSpans(2000)).map((entry) => entry.id)).toEqual(['repeated', 'older'])
    const childrenByParent = await store.childSpansByParentIds(Array.from({ length: 2000 }, () => 'repeated'))
    expect(childrenByParent.get('repeated')).toHaveLength(1)
    await store.close()
  })

  it('bounds the payload bytes one read loads while listing every span', async () => {
    const store = await openStore(uniqueDatabaseName(), { maxPayloadBytesPerRead: 250_000 })
    const payload = { headers: {}, body: 'y'.repeat(60_000), truncated: false, redactedHeaders: [] }
    const newest = Date.now()
    await store.insertBatch('demo', {
      spans: Array.from({ length: 10 }, (unused, index) => ({
        ...startingAt(`span-${index}`, newest - index),
        statusCode: 500,
        error: { message: 'boom "quoted"', stack: 'at x' },
        request: payload
      })),
      childSpans: []
    })
    const listed = await store.recentSpans(10)
    expect(listed.map((entry) => entry.request !== undefined)).toEqual([true, true, true, true, false, false, false, false, false, false])
    expect(listed[0]?.error).toEqual({ message: 'boom "quoted"', stack: 'at x' })
    expect(listed[9]?.error).toEqual({ message: 'boom "quoted"' })
    expect((await store.spanById('span-9'))?.span.request).toEqual(payload)
    await store.close()
  })

  it('stores a batch whose row counts do not fit an integer column', async () => {
    const store = await openStore(uniqueDatabaseName())
    await store.insertBatch('demo', { spans: [span({ id: 'odd-counts' })], childSpans: [dbChild('fraction', 'odd-counts', 1.4), dbChild('huge', 'odd-counts', 1e300)] })
    const childSpans = (await store.spanById('odd-counts'))?.childSpans ?? []
    expect(Object.fromEntries(childSpans.map((child) => [child.id, child.kind === 'db' ? child.rowCount : undefined]))).toEqual({ fraction: 1, huge: null })
    await store.close()
  })

  describe('upgrade of tables created by 0.2.1', () => {
    async function createOldTables(retentionDays: number | null): Promise<string> {
      const database = uniqueDatabaseName()
      for (const statement of schemaStatementsOfVersion021(database, retentionDays)) await client.command({ query: statement })
      const base = { trace_id: 'trace', method: 'GET', route_pattern: '/users/:id', actual_path: '/users/1', status_code: 200, duration: 5, framework: 'express', runtime: 'node' }
      await client.insert({
        table: `${database}.spans`,
        format: 'JSONEachRow',
        values: [
          { ...base, id: 'old-recent', start_time: Date.now() - dayMs, app_name: 'billing' },
          { ...base, id: 'old-future', start_time: Date.now() + 400 * dayMs, app_name: 'billing' }
        ]
      })
      await client.insert({
        table: `${database}.child_spans`,
        format: 'JSONEachRow',
        values: [{ id: 'old-child', parent_span_id: 'old-recent', trace_id: 'trace', kind: 'db', start_time: Date.now() - dayMs, duration: 1, db_system: 'postgresql', db_statement: 'SELECT 1', db_operation: 'SELECT', db_row_count: 1 }]
      })
      return database
    }

    it('keeps rows and children, moves the ttl to the insertion time and keeps the stored interval', async () => {
      const database = await createOldTables(14)
      for (let start = 0; start < 2; start += 1) {
        const store = await openStore(database, { retentionDays: 7 })
        const detail = await store.spanById('old-recent')
        expect(detail?.childSpans.map((child) => child.id)).toEqual(['old-child'])
        expect((await store.recentSpans(10)).map((entry) => entry.id)).toEqual(['old-recent'])
        expect((await store.childSpansByParentIds(['old-recent'])).get('old-recent')).toHaveLength(1)
        await store.close()
      }
      for (const table of ['spans', 'child_spans']) {
        const definition = await tableDefinition(database, table)
        expect(definition).toContain('TTL toDate(inserted_at) + toIntervalDay(14)')
        expect(definition).toContain('PARTITION BY toDate(fromUnixTimestamp64Milli(toInt64(start_time)))')
      }
      await client.command({ query: `OPTIMIZE TABLE ${database}.spans FINAL` })
      expect(Number((await select<{ total: string }>(`SELECT count() AS total FROM ${database}.spans`))[0]?.total)).toBe(2)
    })

    it('expires rows by insertion time even when their start time is in the future', async () => {
      const database = await createOldTables(14)
      await client.command({
        query: `INSERT INTO ${database}.spans (id, trace_id, method, actual_path, status_code, start_time, duration, framework, runtime, app_name, inserted_at)
          VALUES ('forged', 'trace', 'GET', '/', 200, ${Date.now() + 500 * dayMs}, 1, 'express', 'node', 'intruder', now() - INTERVAL 40 DAY)`
      })
      const store = await openStore(database)
      await vi.waitFor(
        async () => expect((await select<{ id: string }>(`SELECT id FROM ${database}.spans ORDER BY id`)).map((row) => row.id)).toEqual(['old-future', 'old-recent']),
        { timeout: 15_000, interval: 250 }
      )
      await store.close()
    }, 20_000)

    it('leaves tables without a ttl alone', async () => {
      const database = await createOldTables(null)
      const store = await openStore(database, { retentionDays: 30 })
      expect(await tableDefinition(database, 'spans')).not.toContain('TTL')
      await store.close()
    })

    it('stores genuine spans that share a batch with start times from hundreds of days', async () => {
      const database = await createOldTables(14)
      const store = await openStore(database)
      const spread = Array.from({ length: 300 }, (unused, index) => startingAt(`spread-${index}`, Date.now() - index * dayMs))
      await store.insertBatch('billing', { spans: [span({ id: 'genuine' }), ...spread], childSpans: [dbChild('genuine-child', 'genuine')] })
      expect((await store.spanById('genuine'))?.childSpans).toHaveLength(1)
      expect(await partitionCount(database, 'spans')).toBeLessThan(20)
      await store.close()
    })

    it('isolates apps on upgraded tables', async () => {
      const store = await openStore(await createOldTables(14))
      await store.insertBatch('intruder', { spans: [span({ id: 'old-recent', actualPath: '/forged' })], childSpans: [dbChild('forged-child', 'old-recent')] })
      const detail = await store.spanById('old-recent')
      expect(detail?.span.actualPath).toBe('/users/1')
      expect(detail?.childSpans.map((child) => child.id)).toEqual(['old-child'])
      await store.close()
    })
  })
})
