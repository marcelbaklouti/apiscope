import type Database from 'better-sqlite3'
import { FUTURE_START_TOLERANCE_MS } from './store-limits'

const childSpanContentColumns = [
  'id',
  'parent_span_id',
  'trace_id',
  'kind',
  'url',
  'method',
  'status_code',
  'start_time',
  'ttfb',
  'duration',
  'error_json',
  'db_system',
  'db_statement',
  'db_operation',
  'db_target',
  'db_row_count'
]

function childSpansTable(tableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
  app_name TEXT NOT NULL DEFAULT '',
  id TEXT NOT NULL,
  parent_span_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT,
  method TEXT,
  status_code INTEGER,
  start_time REAL NOT NULL,
  ttfb REAL,
  duration REAL NOT NULL,
  error_json TEXT,
  db_system TEXT,
  db_statement TEXT,
  db_operation TEXT,
  db_target TEXT,
  db_row_count INTEGER,
  PRIMARY KEY (app_name, id)
);`
}

const tables = `
CREATE TABLE IF NOT EXISTS spans (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_span_id TEXT,
  load_run_id TEXT,
  method TEXT NOT NULL,
  route_pattern TEXT,
  actual_path TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  start_time REAL NOT NULL,
  ttfb REAL,
  duration REAL NOT NULL,
  framework TEXT NOT NULL,
  runtime TEXT NOT NULL,
  error_json TEXT,
  request_json TEXT,
  response_json TEXT,
  app_name TEXT NOT NULL
);
${childSpansTable('child_spans')}
CREATE TABLE IF NOT EXISTS routes (
  app_name TEXT NOT NULL,
  method TEXT NOT NULL,
  pattern TEXT NOT NULL,
  source_file TEXT,
  PRIMARY KEY (app_name, method, pattern)
);
CREATE TABLE IF NOT EXISTS load_runs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  scenario_json TEXT NOT NULL,
  result_json TEXT NOT NULL
);
`

const indexes = `
DROP INDEX IF EXISTS idx_spans_route;
DROP INDEX IF EXISTS idx_spans_duration;
DROP INDEX IF EXISTS idx_spans_route_duration;
DROP INDEX IF EXISTS idx_spans_route_stats;
CREATE INDEX IF NOT EXISTS idx_spans_app_route_stats ON spans(app_name, route_pattern, method, duration, status_code);
CREATE INDEX IF NOT EXISTS idx_spans_start ON spans(start_time);
DROP INDEX IF EXISTS idx_spans_server_errors;
CREATE INDEX IF NOT EXISTS idx_spans_failed ON spans(start_time) WHERE (status_code >= 500 OR error_json IS NOT NULL);
DROP INDEX IF EXISTS idx_child_parent;
DROP INDEX IF EXISTS idx_child_parent_start;
CREATE INDEX IF NOT EXISTS idx_child_parent_app_start ON child_spans(parent_span_id, app_name, start_time);
CREATE INDEX IF NOT EXISTS idx_load_runs_started ON load_runs(started_at DESC);
`

function hasUnscopedChildSpans(db: Database.Database): boolean {
  const columns = db.pragma('table_info(child_spans)') as Array<{ name: string }>
  return columns.length > 0 && !columns.some((column) => column.name === 'app_name')
}

function scopeChildSpansByApp(db: Database.Database): void {
  const columns = childSpanContentColumns.join(', ')
  const qualifiedColumns = childSpanContentColumns.map((column) => `child.${column}`).join(', ')
  db.exec(`
    DROP TABLE IF EXISTS child_spans_by_app;
    ${childSpansTable('child_spans_by_app')}
    INSERT INTO child_spans_by_app (app_name, ${columns})
      SELECT parent.app_name, ${qualifiedColumns}
      FROM child_spans child JOIN spans parent ON parent.id = child.parent_span_id;
    DROP TABLE child_spans;
    ALTER TABLE child_spans_by_app RENAME TO child_spans;
  `)
}

const adoptUnownedChildSpans = `
UPDATE OR REPLACE child_spans
SET app_name = (SELECT parent.app_name FROM spans parent WHERE parent.id = child_spans.parent_span_id)
WHERE app_name = '' AND EXISTS (SELECT 1 FROM spans parent WHERE parent.id = child_spans.parent_span_id);
`

const deleteOrphanedChildSpans = `
DELETE FROM child_spans
WHERE NOT EXISTS (SELECT 1 FROM spans parent WHERE parent.id = child_spans.parent_span_id AND parent.app_name = child_spans.app_name);
`

export function prepareSchema(db: Database.Database, now: number): void {
  db.transaction(() => {
    db.exec(tables)
    if (hasUnscopedChildSpans(db)) scopeChildSpansByApp(db)
    db.exec(indexes)
    db.exec(adoptUnownedChildSpans)
    db.exec(deleteOrphanedChildSpans)
    db.prepare('UPDATE spans SET start_time = ? WHERE start_time > ?').run(now, now + FUTURE_START_TOLERANCE_MS)
  }).immediate()
}
