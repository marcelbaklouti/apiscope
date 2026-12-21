export const schemaOfVersion021 = `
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
DROP INDEX IF EXISTS idx_spans_route;
DROP INDEX IF EXISTS idx_spans_duration;
DROP INDEX IF EXISTS idx_spans_route_duration;
CREATE INDEX IF NOT EXISTS idx_spans_route_stats ON spans(route_pattern, method, duration, status_code);
CREATE INDEX IF NOT EXISTS idx_spans_start ON spans(start_time);
DROP INDEX IF EXISTS idx_spans_server_errors;
CREATE INDEX IF NOT EXISTS idx_spans_failed ON spans(start_time) WHERE (status_code >= 500 OR error_json IS NOT NULL);
CREATE TABLE IF NOT EXISTS child_spans (
  id TEXT PRIMARY KEY,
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
  db_row_count INTEGER
);
DROP INDEX IF EXISTS idx_child_parent;
CREATE INDEX IF NOT EXISTS idx_child_parent_start ON child_spans(parent_span_id, start_time);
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
CREATE INDEX IF NOT EXISTS idx_load_runs_started ON load_runs(started_at DESC);
`
