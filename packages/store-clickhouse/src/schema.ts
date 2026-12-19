const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/

export function assertClickHouseIdentifier(name: string, label: string): string {
  if (!identifierPattern.test(name)) {
    throw new Error(`invalid clickhouse ${label} name ${JSON.stringify(name)}: expected letters, digits and underscores, not starting with a digit`)
  }
  return name
}

export function assertRetentionDays(retentionDays: number | null): number | null {
  if (retentionDays === null) return null
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new Error(`invalid clickhouse retentionDays ${String(retentionDays)}: expected a positive integer or null`)
  }
  return retentionDays
}

const spansStartTimeIndex = 'idx_spans_start_time start_time TYPE minmax GRANULARITY 1'
const spansIdIndex = 'idx_spans_id id TYPE bloom_filter(0.001) GRANULARITY 1'
const spansActualPathIndex = 'idx_spans_actual_path actual_path TYPE ngrambf_v1(4, 4096, 3, 0) GRANULARITY 1'
const routeStatsProjection = `route_stats (
      SELECT route_pattern, method, count(), countIf(status_code >= 500), quantiles(0.5, 0.95, 0.99)(duration)
      GROUP BY route_pattern, method
    )`

export function schemaStatements(databaseName: string, retentionDaysInput: number | null): string[] {
  const database = assertClickHouseIdentifier(databaseName, 'database')
  const retentionDays = assertRetentionDays(retentionDaysInput)
  const spansTtl = retentionDays === null ? '' : `\n    TTL toDate(fromUnixTimestamp64Milli(toInt64(start_time))) + INTERVAL ${retentionDays} DAY`
  const childSpansTtl = retentionDays === null ? '' : `\n    TTL toDate(fromUnixTimestamp64Milli(toInt64(start_time))) + INTERVAL ${retentionDays} DAY`
  return [
    `CREATE DATABASE IF NOT EXISTS ${database}`,
    `CREATE TABLE IF NOT EXISTS ${database}.spans (
      id String,
      trace_id String,
      parent_span_id Nullable(String),
      load_run_id Nullable(String),
      method String,
      route_pattern Nullable(String),
      actual_path String,
      status_code UInt16,
      start_time Float64,
      ttfb Nullable(Float64),
      duration Float64,
      framework String,
      runtime String,
      error_json Nullable(String),
      request_json Nullable(String),
      response_json Nullable(String),
      app_name String,
      inserted_at DateTime DEFAULT now(),
      INDEX ${spansStartTimeIndex},
      INDEX ${spansIdIndex},
      INDEX ${spansActualPathIndex},
      PROJECTION ${routeStatsProjection}
    ) ENGINE = MergeTree
    PARTITION BY toDate(fromUnixTimestamp64Milli(toInt64(start_time)))
    ORDER BY (app_name, route_pattern, method, start_time, id)${spansTtl}
    SETTINGS allow_nullable_key = 1`,
    `CREATE TABLE IF NOT EXISTS ${database}.child_spans (
      id String,
      parent_span_id String,
      trace_id String,
      kind String,
      url Nullable(String),
      method Nullable(String),
      status_code Nullable(UInt16),
      start_time Float64,
      ttfb Nullable(Float64),
      duration Float64,
      error_json Nullable(String),
      db_system Nullable(String),
      db_statement Nullable(String),
      db_operation Nullable(String),
      db_target Nullable(String),
      db_row_count Nullable(Int64),
      inserted_at DateTime DEFAULT now()
    ) ENGINE = MergeTree
    PARTITION BY toDate(fromUnixTimestamp64Milli(toInt64(start_time)))
    ORDER BY (parent_span_id, start_time, id)${childSpansTtl}`,
    `ALTER TABLE ${database}.spans ADD INDEX IF NOT EXISTS ${spansStartTimeIndex}`,
    `ALTER TABLE ${database}.spans ADD INDEX IF NOT EXISTS ${spansIdIndex}`,
    `ALTER TABLE ${database}.spans ADD INDEX IF NOT EXISTS ${spansActualPathIndex}`,
    `ALTER TABLE ${database}.spans ADD PROJECTION IF NOT EXISTS ${routeStatsProjection}`,
    `CREATE TABLE IF NOT EXISTS ${database}.routes (
      app_name String,
      method String,
      pattern String,
      source_file Nullable(String),
      updated_at DateTime DEFAULT now()
    ) ENGINE = ReplacingMergeTree(updated_at)
    ORDER BY (app_name, method, pattern)`,
    `CREATE TABLE IF NOT EXISTS ${database}.load_runs (
      id String,
      name String,
      started_at Int64,
      scenario_json String,
      result_json String
    ) ENGINE = MergeTree
    ORDER BY (started_at, id)`
  ]
}
