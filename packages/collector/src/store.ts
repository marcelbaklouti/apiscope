import { renameSync } from 'node:fs'
import Database from 'better-sqlite3'
import type { ChildSpan, RequestSpan, RouteRegistryEntry } from '@apiscope/core'
import type { RouteStats, SpanFilter, SpanStore, StatusClass, StoredLoadRun, StoredLoadRunSummary } from './store-interface'

interface SpanRow {
  id: string
  trace_id: string
  parent_span_id: string | null
  load_run_id: string | null
  method: string
  route_pattern: string | null
  actual_path: string
  status_code: number
  start_time: number
  ttfb: number | null
  duration: number
  framework: string
  runtime: string
  error_json: string | null
  request_json: string | null
  response_json: string | null
}

interface ChildSpanRow {
  id: string
  parent_span_id: string
  trace_id: string
  kind: string
  url: string | null
  method: string | null
  status_code: number | null
  start_time: number
  ttfb: number | null
  duration: number
  error_json: string | null
  db_system: string | null
  db_statement: string | null
  db_operation: string | null
  db_target: string | null
  db_row_count: number | null
}

const schema = `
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

function rowToSpan(row: SpanRow): RequestSpan {
  const span: RequestSpan = {
    id: row.id,
    traceId: row.trace_id,
    method: row.method,
    routePattern: row.route_pattern,
    actualPath: row.actual_path,
    statusCode: row.status_code,
    timing: { start: row.start_time, ttfb: row.ttfb, duration: row.duration },
    framework: row.framework,
    runtime: row.runtime as RequestSpan['runtime']
  }
  if (row.parent_span_id !== null) span.parentSpanId = row.parent_span_id
  if (row.load_run_id !== null) span.loadRunId = row.load_run_id
  if (row.error_json !== null) span.error = JSON.parse(row.error_json)
  if (row.request_json !== null) span.request = JSON.parse(row.request_json)
  if (row.response_json !== null) span.response = JSON.parse(row.response_json)
  return span
}

function rowToChildSpan(row: ChildSpanRow): ChildSpan {
  const base = {
    id: row.id,
    parentSpanId: row.parent_span_id,
    traceId: row.trace_id,
    timing: { start: row.start_time, ttfb: row.ttfb, duration: row.duration },
    ...(row.error_json === null ? {} : { error: JSON.parse(row.error_json) })
  }
  if (row.kind === 'db') {
    return {
      ...base,
      kind: 'db',
      system: row.db_system ?? '',
      statement: row.db_statement ?? '',
      operation: row.db_operation ?? '',
      target: row.db_target,
      rowCount: row.db_row_count
    }
  }
  return {
    ...base,
    kind: 'fetch',
    url: row.url ?? '',
    method: row.method ?? '',
    statusCode: row.status_code
  }
}

function isHealthy(db: Database.Database): boolean {
  const result = db.pragma('integrity_check') as Array<{ integrity_check: string }>
  return result[0]?.integrity_check === 'ok'
}

function openDatabase(dbPath: string): { db: Database.Database; recovered: boolean } {
  if (dbPath === ':memory:') return { db: new Database(dbPath), recovered: false }
  try {
    const db = new Database(dbPath)
    if (isHealthy(db)) return { db, recovered: false }
    db.close()
  } catch {
  }
  renameSync(dbPath, `${dbPath}.corrupt-${Date.now()}`)
  return { db: new Database(dbPath), recovered: true }
}

type StatementValue = string | number | null

function spanValues(appName: string, span: RequestSpan): StatementValue[] {
  return [
    span.id,
    span.traceId,
    span.parentSpanId ?? null,
    span.loadRunId ?? null,
    span.method,
    span.routePattern,
    span.actualPath,
    span.statusCode,
    span.timing.start,
    span.timing.ttfb,
    span.timing.duration,
    span.framework,
    span.runtime,
    span.error === undefined ? null : JSON.stringify(span.error),
    span.request === undefined ? null : JSON.stringify(span.request),
    span.response === undefined ? null : JSON.stringify(span.response),
    appName
  ]
}

function childSpanValues(childSpan: ChildSpan): StatementValue[] {
  const errorJson = childSpan.error === undefined ? null : JSON.stringify(childSpan.error)
  const { start, ttfb, duration } = childSpan.timing
  if (childSpan.kind === 'db') {
    return [
      childSpan.id,
      childSpan.parentSpanId,
      childSpan.traceId,
      'db',
      null,
      null,
      null,
      start,
      ttfb,
      duration,
      errorJson,
      childSpan.system,
      childSpan.statement,
      childSpan.operation,
      childSpan.target,
      childSpan.rowCount
    ]
  }
  return [
    childSpan.id,
    childSpan.parentSpanId,
    childSpan.traceId,
    childSpan.kind,
    childSpan.url,
    childSpan.method,
    childSpan.statusCode,
    start,
    ttfb,
    duration,
    errorJson,
    null,
    null,
    null,
    null,
    null
  ]
}

const statusClassConditions: Record<StatusClass, string> = {
  '1xx': 'status_code >= 100 AND status_code < 200',
  '2xx': 'status_code >= 200 AND status_code < 300',
  '3xx': 'status_code >= 300 AND status_code < 400',
  '4xx': 'status_code >= 400 AND status_code < 500',
  '5xx': 'status_code >= 500 AND status_code < 600'
}

const spanColumns =
  '(id, trace_id, parent_span_id, load_run_id, method, route_pattern, actual_path, status_code, start_time, ttfb, duration, framework, runtime, error_json, request_json, response_json, app_name)'
const spanPlaceholders = `(${new Array(17).fill('?').join(', ')})`

class SqliteStatements {
  readonly insertSpanIfAbsent: Database.Statement
  readonly replaceSpan: Database.Statement
  readonly upsertChildSpan: Database.Statement
  readonly dropOldestSpans: Database.Statement
  readonly dropChildSpansOfParents: Database.Statement
  readonly countSpans: Database.Statement
  readonly childSpansOfParents: Database.Statement
  readonly spanById: Database.Statement
  readonly childSpansOfParent: Database.Statement
  readonly recentSpans: Database.Statement
  readonly spansByLoadRun: Database.Statement
  readonly routeGroups: Database.Statement
  readonly durationAtOffset: Database.Statement
  readonly clearRoutesOfApp: Database.Statement
  readonly insertRoute: Database.Statement
  readonly listRoutes: Database.Statement
  readonly clearChildSpans: Database.Statement
  readonly clearSpans: Database.Statement
  readonly insertLoadRun: Database.Statement
  readonly listLoadRuns: Database.Statement
  readonly loadRunById: Database.Statement

  constructor(db: Database.Database) {
    this.insertSpanIfAbsent = db.prepare(`INSERT INTO spans ${spanColumns} VALUES ${spanPlaceholders} ON CONFLICT(id) DO NOTHING`)
    this.replaceSpan = db.prepare(`INSERT OR REPLACE INTO spans ${spanColumns} VALUES ${spanPlaceholders}`)
    this.upsertChildSpan = db.prepare(
      `INSERT OR REPLACE INTO child_spans
       (id, parent_span_id, trace_id, kind, url, method, status_code, start_time, ttfb, duration, error_json, db_system, db_statement, db_operation, db_target, db_row_count)
       VALUES (${new Array(16).fill('?').join(', ')})`
    )
    this.dropOldestSpans = db.prepare(`DELETE FROM spans WHERE rowid IN (SELECT rowid FROM spans ORDER BY rowid ASC LIMIT ?) RETURNING id`).pluck()
    this.dropChildSpansOfParents = db.prepare(`DELETE FROM child_spans WHERE parent_span_id IN (SELECT value FROM json_each(?))`)
    this.countSpans = db.prepare(`SELECT COUNT(*) FROM spans`).pluck()
    this.childSpansOfParents = db.prepare(
      `SELECT * FROM child_spans WHERE parent_span_id IN (SELECT value FROM json_each(?)) ORDER BY parent_span_id, start_time ASC`
    )
    this.spanById = db.prepare(`SELECT * FROM spans WHERE id = ?`)
    this.childSpansOfParent = db.prepare(`SELECT * FROM child_spans WHERE parent_span_id = ? ORDER BY start_time ASC`)
    this.recentSpans = db.prepare(`SELECT * FROM spans ORDER BY start_time DESC, rowid DESC LIMIT ?`)
    this.spansByLoadRun = db.prepare(`SELECT * FROM spans WHERE load_run_id = ? ORDER BY rowid DESC LIMIT ?`)
    this.routeGroups = db.prepare(
      `SELECT route_pattern, method, COUNT(*) AS count, SUM(CASE WHEN status_code >= 500 THEN 1 ELSE 0 END) AS errorCount
       FROM spans GROUP BY route_pattern, method ORDER BY count DESC`
    )
    this.durationAtOffset = db
      .prepare(`SELECT duration FROM spans WHERE route_pattern IS ? AND method = ? ORDER BY duration ASC LIMIT 1 OFFSET ?`)
      .pluck()
    this.clearRoutesOfApp = db.prepare(`DELETE FROM routes WHERE app_name = ?`)
    this.insertRoute = db.prepare(`INSERT INTO routes (app_name, method, pattern, source_file) VALUES (@appName, @method, @pattern, @sourceFile)`)
    this.listRoutes = db.prepare(`SELECT app_name, method, pattern, source_file FROM routes ORDER BY app_name, pattern, method`)
    this.clearChildSpans = db.prepare('DELETE FROM child_spans')
    this.clearSpans = db.prepare('DELETE FROM spans')
    this.insertLoadRun = db.prepare(
      `INSERT OR REPLACE INTO load_runs (id, name, started_at, scenario_json, result_json)
       VALUES (@id, @name, @startedAt, @scenarioJson, @resultJson)`
    )
    this.listLoadRuns = db.prepare(`SELECT id, name, started_at AS startedAt FROM load_runs ORDER BY started_at DESC`)
    this.loadRunById = db.prepare(
      `SELECT id, name, started_at AS startedAt, scenario_json AS scenarioJson, result_json AS resultJson
       FROM load_runs WHERE id = ?`
    )
  }
}

export class SqliteSpanStore implements SpanStore {
  private readonly db: Database.Database
  private readonly retentionRows: number
  private readonly statements: SqliteStatements
  private storedSpanCount: number
  readonly recoveredFromCorruption: boolean

  constructor(dbPath: string, options: { retentionRows?: number } = {}) {
    const opened = openDatabase(dbPath)
    this.db = opened.db
    this.recoveredFromCorruption = opened.recovered
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('temp_store = MEMORY')
    this.db.exec(schema)
    this.retentionRows = options.retentionRows ?? 50000
    this.statements = new SqliteStatements(this.db)
    this.storedSpanCount = this.statements.countSpans.get() as number
  }

  async init(): Promise<void> {}

  async insertBatch(appName: string, batch: { spans: RequestSpan[]; childSpans: ChildSpan[] }): Promise<void> {
    const statements = this.statements
    const transaction = this.db.transaction(() => {
      let insertedSpanCount = 0
      for (const span of batch.spans) {
        const values = spanValues(appName, span)
        if (statements.insertSpanIfAbsent.run(values).changes === 1) insertedSpanCount += 1
        else statements.replaceSpan.run(values)
      }
      for (const childSpan of batch.childSpans) statements.upsertChildSpan.run(childSpanValues(childSpan))
      const excess = this.storedSpanCount + insertedSpanCount - this.retentionRows
      if (excess > 0) {
        const removedIds = statements.dropOldestSpans.all(excess) as string[]
        statements.dropChildSpansOfParents.run(JSON.stringify(removedIds))
        return insertedSpanCount - removedIds.length
      }
      return insertedSpanCount
    })
    this.storedSpanCount += transaction()
  }

  async replaceRoutes(appName: string, routes: RouteRegistryEntry[]): Promise<void> {
    const statements = this.statements
    const transaction = this.db.transaction(() => {
      statements.clearRoutesOfApp.run(appName)
      for (const route of routes) {
        statements.insertRoute.run({ appName, method: route.method, pattern: route.pattern, sourceFile: route.sourceFile ?? null })
      }
    })
    transaction()
  }

  async listRoutes(): Promise<Array<{ appName: string } & RouteRegistryEntry>> {
    const rows = this.statements.listRoutes.all() as Array<{ app_name: string; method: string; pattern: string; source_file: string | null }>
    return rows.map((row) => {
      const entry: { appName: string } & RouteRegistryEntry = {
        appName: row.app_name,
        method: row.method,
        pattern: row.pattern
      }
      if (row.source_file !== null) entry.sourceFile = row.source_file
      return entry
    })
  }

  async recentSpans(limit: number): Promise<RequestSpan[]> {
    return (this.statements.recentSpans.all(limit) as SpanRow[]).map(rowToSpan)
  }

  async spansByLoadRun(loadRunId: string, limit: number): Promise<RequestSpan[]> {
    return (this.statements.spansByLoadRun.all(loadRunId, limit) as SpanRow[]).map(rowToSpan)
  }

  async searchSpans(filter: SpanFilter, limit: number): Promise<RequestSpan[]> {
    const conditions: string[] = []
    const parameters: Array<string | number> = []
    if (filter.method !== undefined) {
      conditions.push('method = ?')
      parameters.push(filter.method)
    }
    if (filter.routePattern !== undefined) {
      conditions.push('route_pattern = ?')
      parameters.push(filter.routePattern)
    }
    if (filter.statusClass !== undefined) conditions.push(statusClassConditions[filter.statusClass])
    if (filter.statusCode !== undefined) {
      conditions.push('status_code = ?')
      parameters.push(filter.statusCode)
    }
    if (filter.minDurationMs !== undefined) {
      conditions.push('duration >= ?')
      parameters.push(filter.minDurationMs)
    }
    if (filter.appName !== undefined) {
      conditions.push('app_name = ?')
      parameters.push(filter.appName)
    }
    if (filter.pathContains !== undefined && filter.pathContains !== '') {
      conditions.push('instr(actual_path, ?) > 0')
      parameters.push(filter.pathContains)
    }
    if (filter.loadRunId !== undefined) {
      conditions.push('load_run_id = ?')
      parameters.push(filter.loadRunId)
    }
    if (filter.errorsOnly === true) conditions.push('(status_code >= 500 OR error_json IS NOT NULL)')
    if (filter.before !== undefined) {
      conditions.push('start_time < ?')
      parameters.push(filter.before)
    }
    const whereClause = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`
    const rows = this.db
      .prepare(`SELECT * FROM spans ${whereClause} ORDER BY start_time DESC, rowid DESC LIMIT ?`)
      .all(...parameters, limit) as SpanRow[]
    return rows.map(rowToSpan)
  }

  async clearSpans(): Promise<void> {
    const statements = this.statements
    this.db.transaction(() => {
      statements.clearChildSpans.run()
      statements.clearSpans.run()
    })()
    this.storedSpanCount = 0
  }

  async spanById(id: string): Promise<{ span: RequestSpan; childSpans: ChildSpan[] } | null> {
    const row = this.statements.spanById.get(id) as SpanRow | undefined
    if (row === undefined) return null
    const childRows = this.statements.childSpansOfParent.all(id) as ChildSpanRow[]
    return { span: rowToSpan(row), childSpans: childRows.map(rowToChildSpan) }
  }

  async childSpansByParentIds(parentSpanIds: readonly string[]): Promise<Map<string, ChildSpan[]>> {
    const childrenByParent = new Map<string, ChildSpan[]>()
    if (parentSpanIds.length === 0) return childrenByParent
    const rows = this.statements.childSpansOfParents.all(JSON.stringify(parentSpanIds)) as ChildSpanRow[]
    for (const row of rows) {
      const siblings = childrenByParent.get(row.parent_span_id)
      if (siblings === undefined) childrenByParent.set(row.parent_span_id, [rowToChildSpan(row)])
      else siblings.push(rowToChildSpan(row))
    }
    return childrenByParent
  }

  async routeStats(): Promise<RouteStats[]> {
    const groups = this.statements.routeGroups.all() as Array<{ route_pattern: string | null; method: string; count: number; errorCount: number }>
    const durationAtOffset = this.statements.durationAtOffset
    const percentileOf = (pattern: string | null, method: string, count: number, quantile: number): number => {
      const offset = Math.min(count - 1, Math.ceil(quantile * count) - 1)
      const duration = durationAtOffset.get(pattern, method, Math.max(0, offset)) as number | undefined
      return duration ?? 0
    }
    return groups.map((group) => ({
      routePattern: group.route_pattern,
      method: group.method,
      count: group.count,
      errorCount: group.errorCount,
      p50: percentileOf(group.route_pattern, group.method, group.count, 0.5),
      p95: percentileOf(group.route_pattern, group.method, group.count, 0.95),
      p99: percentileOf(group.route_pattern, group.method, group.count, 0.99)
    }))
  }

  async insertLoadRun(run: StoredLoadRun): Promise<void> {
    this.statements.insertLoadRun.run(run)
  }

  async listLoadRuns(): Promise<StoredLoadRunSummary[]> {
    return this.statements.listLoadRuns.all() as StoredLoadRunSummary[]
  }

  async loadRunById(id: string): Promise<StoredLoadRun | null> {
    const row = this.statements.loadRunById.get(id) as StoredLoadRun | undefined
    return row ?? null
  }

  async close(): Promise<void> {
    this.db.close()
  }
}
