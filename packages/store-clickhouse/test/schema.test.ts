import { describe, expect, it } from 'vitest'
import { schemaStatements } from '../src/schema'

describe('clickhouse schema', () => {
  it('creates skip indexes for time and id lookups and a route stats projection', () => {
    const schema = schemaStatements('apiscope', 30).join('\n')
    expect(schema).toContain('INDEX idx_spans_start_time start_time TYPE minmax GRANULARITY 1')
    expect(schema).toContain('INDEX idx_spans_id id TYPE bloom_filter(0.001) GRANULARITY 1')
    expect(schema).toContain('INDEX idx_spans_actual_path actual_path TYPE ngrambf_v1(4, 4096, 3, 0) GRANULARITY 1')
    expect(schema).toContain('PROJECTION route_stats')
  })

  it('adds the indexes and projection to tables created by older versions', () => {
    const statements = schemaStatements('apiscope', 30)
    expect(statements).toContain('ALTER TABLE apiscope.spans ADD INDEX IF NOT EXISTS idx_spans_start_time start_time TYPE minmax GRANULARITY 1')
    expect(statements).toContain('ALTER TABLE apiscope.spans ADD INDEX IF NOT EXISTS idx_spans_id id TYPE bloom_filter(0.001) GRANULARITY 1')
    expect(statements).toContain('ALTER TABLE apiscope.spans ADD INDEX IF NOT EXISTS idx_spans_actual_path actual_path TYPE ngrambf_v1(4, 4096, 3, 0) GRANULARITY 1')
    expect(statements.some((statement) => statement.startsWith('ALTER TABLE apiscope.spans ADD PROJECTION IF NOT EXISTS route_stats'))).toBe(true)
  })
})
