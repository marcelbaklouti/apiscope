import { describe, expect, it } from 'vitest'
import { schemaStatements } from '../src/schema'
import { ClickHouseSpanStore } from '../src/store'

const unsafeDatabaseNames = [
  'apiscope; DROP DATABASE system',
  'apiscope.spans',
  '1apiscope',
  'api-scope',
  'apiscope`',
  ' apiscope',
  '',
  'apiscope\n'
]

describe('clickhouse identifier validation', () => {
  it.each(unsafeDatabaseNames)('refuses the database name %j at construction', (database) => {
    expect(() => new ClickHouseSpanStore({ url: 'http://127.0.0.1:8123', database })).toThrow(/invalid clickhouse database name/)
  })

  it('does not echo the rejected name verbatim beyond a json-quoted form', () => {
    expect(() => new ClickHouseSpanStore({ url: 'http://127.0.0.1:8123', database: 'a;b' })).toThrow('"a;b"')
  })

  it.each(['apiscope', '_private', 'apiscope_2026', 'A1'])('accepts the database name %j', async (database) => {
    const store = new ClickHouseSpanStore({ url: 'http://127.0.0.1:8123', database })
    await store.close()
  })

  it('defaults the database name to apiscope', async () => {
    const store = new ClickHouseSpanStore({ url: 'http://127.0.0.1:8123' })
    await store.close()
  })

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0])('refuses the retention %s days at construction', (retentionDays) => {
    expect(() => new ClickHouseSpanStore({ url: 'http://127.0.0.1:8123', retentionDays })).toThrow(/invalid clickhouse retentionDays/)
  })

  it('accepts a null retention for unlimited storage', async () => {
    const store = new ClickHouseSpanStore({ url: 'http://127.0.0.1:8123', retentionDays: null })
    await store.close()
  })

  it('refuses unsafe identifiers when building schema statements directly', () => {
    expect(() => schemaStatements('apiscope; DROP TABLE x', 30)).toThrow(/invalid clickhouse database name/)
    expect(() => schemaStatements('apiscope', 2.5)).toThrow(/invalid clickhouse retentionDays/)
  })

  it('builds schema statements that only reference the validated database', () => {
    const statements = schemaStatements('apiscope_test', 7)
    expect(statements[0]).toBe('CREATE DATABASE IF NOT EXISTS apiscope_test')
    expect(statements.join('\n')).toContain('INTERVAL 7 DAY')
  })
})
