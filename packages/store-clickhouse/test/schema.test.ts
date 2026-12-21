import { describe, expect, it } from 'vitest'
import { retentionMigrationStatements, schemaStatements } from '../src/schema'

describe('clickhouse schema', () => {
  it('creates skip indexes for time and id lookups and a route stats projection', () => {
    const schema = schemaStatements('apiscope', 30).join('\n')
    expect(schema).toContain('INDEX idx_spans_start_time start_time TYPE minmax GRANULARITY 1')
    expect(schema).toContain('INDEX idx_spans_id id TYPE bloom_filter(0.001) GRANULARITY 1')
    expect(schema).toContain('INDEX idx_spans_actual_path actual_path TYPE ngrambf_v1(4, 4096, 3, 0) GRANULARITY 1')
    expect(schema).toContain('PROJECTION route_stats_by_app')
  })

  it('adds the indexes and projection to tables created by older versions', () => {
    const statements = schemaStatements('apiscope', 30)
    expect(statements).toContain('ALTER TABLE apiscope.spans ADD INDEX IF NOT EXISTS idx_spans_start_time start_time TYPE minmax GRANULARITY 1')
    expect(statements).toContain('ALTER TABLE apiscope.spans ADD INDEX IF NOT EXISTS idx_spans_id id TYPE bloom_filter(0.001) GRANULARITY 1')
    expect(statements).toContain('ALTER TABLE apiscope.spans ADD INDEX IF NOT EXISTS idx_spans_actual_path actual_path TYPE ngrambf_v1(4, 4096, 3, 0) GRANULARITY 1')
    expect(statements.some((statement) => statement.startsWith('ALTER TABLE apiscope.spans ADD PROJECTION IF NOT EXISTS route_stats_by_app'))).toBe(true)
    expect(statements).toContain('ALTER TABLE apiscope.spans DROP PROJECTION IF EXISTS route_stats')
  })

  it('partitions and expires new tables by insertion time only', () => {
    const createStatements = schemaStatements('apiscope', 30).filter((statement) => /CREATE TABLE IF NOT EXISTS apiscope\.(child_)?spans /.test(statement))
    expect(createStatements).toHaveLength(2)
    for (const statement of createStatements) {
      expect(statement).toContain('PARTITION BY toDate(inserted_at)')
      expect(statement).toContain('TTL toDate(inserted_at) + INTERVAL 30 DAY')
    }
  })

  it('moves only the known start time ttl of an existing table', () => {
    const definition = (ttl: string) => ({ name: 'spans', partition_key: '', create_table_query: `CREATE TABLE apiscope.spans (id String) ENGINE = MergeTree ORDER BY id${ttl} SETTINGS index_granularity = 8192` })
    const startTimeTtl = 'TTL toDate(fromUnixTimestamp64Milli(toInt64(start_time))) + toIntervalDay(14)'
    expect(retentionMigrationStatements('apiscope', [definition(` ${startTimeTtl}`)])).toEqual([
      'ALTER TABLE apiscope.spans MODIFY TTL toDate(inserted_at) + INTERVAL 14 DAY'
    ])
    const untouched = ['', ' TTL toDate(inserted_at) + toIntervalDay(14)', ` ${startTimeTtl} TO VOLUME 'cold'`, ` ${startTimeTtl}, toDate(inserted_at) + toIntervalDay(90)`]
    for (const ttl of untouched) expect(retentionMigrationStatements('apiscope', [definition(ttl)])).toEqual([])
  })
})
