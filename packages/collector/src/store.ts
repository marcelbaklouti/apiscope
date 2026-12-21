import type Database from 'better-sqlite3'
import type { ChildSpan, RequestSpan, RouteRegistryEntry } from '@apiscope/core'
import { spansGroupedByApp, type OwnedSpan } from './owned-span'
import type { InsertOutcome, RouteStats, SpanFilter, SpanStore, StatusClass, StoredLoadRun, StoredLoadRunSummary } from './store-interface'
import { openDatabase, restrictDatabaseFiles } from './sqlite-files'
import { prepareSchema } from './sqlite-schema'
import {
  MAX_CHILD_SPANS_PER_PARENT,
  MAX_CHILD_SPANS_PER_READ,
  MAX_PAYLOAD_BYTES_PER_READ,
  MAX_ROUTE_STATS,
  MAX_ROUTE_STATS_PER_APP,
  MIN_STORED_BYTES_LIMIT,
  STORED_BYTES_PER_RETAINED_SPAN
} from './store-limits'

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
  app_name: string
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

function withoutPayloads(row: SpanRow): SpanRow {
  const errorJson = row.error_json === null ? null : JSON.stringify({ message: (JSON.parse(row.error_json) as { message: string }).message })
  return { ...row, request_json: null, response_json: null, error_json: errorJson }
}

function textBytes(text: string | null): number {
  return text === null ? 0 : Buffer.byteLength(text, 'utf8')
}

function payloadBytes(row: SpanRow): number {
  return textBytes(row.request_json) + textBytes(row.response_json) + textBytes(row.error_json)
}

function childContentBytes(row: ChildSpanRow): number {
  return textBytes(row.url) + textBytes(row.db_statement) + textBytes(row.error_json)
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

function childSpanValues(appName: string, childSpan: ChildSpan): StatementValue[] {
  const errorJson = childSpan.error === undefined ? null : JSON.stringify(childSpan.error)
  const { start, ttfb, duration } = childSpan.timing
  if (childSpan.kind === 'db') {
    return [
      appName,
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
    appName,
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

const BYTE_LIMIT_PRUNE_SHARE = 0.1

const spanColumns =
  '(id, trace_id, parent_span_id, load_run_id, method, route_pattern, actual_path, status_code, start_time, ttfb, duration, framework, runtime, error_json, request_json, response_json, app_name)'
const spanAssignments = [
  'trace_id',
  'parent_span_id',
  'load_run_id',
  'method',
  'route_pattern',
  'actual_path',
  'status_code',
  'start_time',
  'ttfb',
  'duration',
  'framework',
  'runtime',
  'error_json',
  'request_json',
  'response_json'
]
  .map((column) => `${column} = excluded.${column}`)
  .join(', ')
const childSpanColumns =
  '(app_name, id, parent_span_id, trace_id, kind, url, method, status_code, start_time, ttfb, duration, error_json, db_system, db_statement, db_operation, db_target, db_row_count)'
const childSpanPlaceholders = `(${new Array(17).fill('?').join(', ')})`
const spanPlaceholders = `(${new Array(17).fill('?').join(', ')})`

class SqliteStatements {
  readonly insertSpanIfAbsent: Database.Statement
  readonly replaceSpan: Database.Statement
  readonly insertChildSpanIfAbsent: Database.Statement
  readonly replaceChildSpan: Database.Statement
  readonly dropOldestSpans: Database.Statement
  readonly dropChildSpansOfParents: Database.Statement
  readonly countSpans: Database.Statement
  readonly spanBelongsToApp: Database.Statement
  readonly countChildSpansOfParent: Database.Statement
  readonly childSpanExists: Database.Statement
  readonly pageCount: Database.Statement
  readonly freePageCount: Database.Statement
  readonly pageSize: Database.Statement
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
    this.replaceSpan = db.prepare(
      `INSERT INTO spans ${spanColumns} VALUES ${spanPlaceholders}
       ON CONFLICT(id) DO UPDATE SET ${spanAssignments} WHERE spans.app_name = excluded.app_name`
    )
    this.insertChildSpanIfAbsent = db.prepare(`INSERT INTO child_spans ${childSpanColumns} VALUES ${childSpanPlaceholders} ON CONFLICT(app_name, id) DO NOTHING`)
    this.replaceChildSpan = db.prepare(`INSERT OR REPLACE INTO child_spans ${childSpanColumns} VALUES ${childSpanPlaceholders}`)
    this.dropOldestSpans = db.prepare(`DELETE FROM spans WHERE rowid IN (SELECT rowid FROM spans ORDER BY rowid ASC LIMIT ?) RETURNING id`).pluck()
    this.dropChildSpansOfParents = db.prepare(`DELETE FROM child_spans WHERE parent_span_id IN (SELECT value FROM json_each(?))`)
    this.countSpans = db.prepare(`SELECT COUNT(*) FROM spans`).pluck()
    this.spanBelongsToApp = db.prepare(`SELECT 1 FROM spans WHERE id = ? AND app_name = ?`).pluck()
    this.countChildSpansOfParent = db.prepare(`SELECT COUNT(*) FROM child_spans WHERE parent_span_id = ? AND app_name = ?`).pluck()
    this.childSpanExists = db.prepare(`SELECT 1 FROM child_spans WHERE app_name = ? AND id = ?`).pluck()
    this.pageCount = db.prepare(`PRAGMA page_count`).pluck()
    this.freePageCount = db.prepare(`PRAGMA freelist_count`).pluck()
    this.pageSize = db.prepare(`PRAGMA page_size`).pluck()
    this.spanById = db.prepare(`SELECT * FROM spans WHERE id = ?`)
    this.childSpansOfParent = db.prepare(
      `SELECT child.* FROM spans parent
       JOIN child_spans child ON child.parent_span_id = parent.id AND child.app_name = parent.app_name
       WHERE parent.id = ? ORDER BY child.start_time ASC LIMIT ?`
    )
    this.recentSpans = db.prepare(`SELECT * FROM spans ORDER BY start_time DESC, rowid DESC LIMIT ?`)
    this.spansByLoadRun = db.prepare(`SELECT * FROM spans WHERE load_run_id = ? ORDER BY rowid DESC LIMIT ?`)
    this.routeGroups = db.prepare(
      `SELECT * FROM (
         SELECT app_name, route_pattern, method, COUNT(*) AS count, SUM(CASE WHEN status_code >= 500 THEN 1 ELSE 0 END) AS errorCount,
           ROW_NUMBER() OVER (PARTITION BY app_name ORDER BY COUNT(*) DESC) AS rankInApp
         FROM spans GROUP BY app_name, route_pattern, method
       ) WHERE rankInApp <= ${MAX_ROUTE_STATS_PER_APP} ORDER BY rankInApp LIMIT ${MAX_ROUTE_STATS}`
    )
    this.durationAtOffset = db
      .prepare(`SELECT duration FROM spans WHERE app_name = ? AND route_pattern IS ? AND method = ? ORDER BY duration ASC LIMIT 1 OFFSET ?`)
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

export interface SqliteSpanStoreOptions {
  retentionRows?: number
  maxStoredBytes?: number
  maxPayloadBytesPerRead?: number
}

export class SqliteSpanStore implements SpanStore {
  private readonly db: Database.Database
  private readonly retentionRows: number
  private readonly maxStoredBytes: number
  private readonly maxPayloadBytesPerRead: number
  private readonly statements: SqliteStatements
  private storedSpanCount: number
  readonly recoveredFromCorruption: boolean

  constructor(dbPath: string, options: SqliteSpanStoreOptions = {}) {
    const opened = openDatabase(dbPath)
    this.db = opened.db
    this.recoveredFromCorruption = opened.recovered
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('synchronous = NORMAL')
    this.db.pragma('temp_store = MEMORY')
    prepareSchema(this.db, Date.now())
    restrictDatabaseFiles(dbPath)
    this.retentionRows = options.retentionRows ?? 50000
    this.maxStoredBytes = options.maxStoredBytes ?? Math.max(MIN_STORED_BYTES_LIMIT, this.retentionRows * STORED_BYTES_PER_RETAINED_SPAN)
    this.maxPayloadBytesPerRead = options.maxPayloadBytesPerRead ?? MAX_PAYLOAD_BYTES_PER_READ
    this.statements = new SqliteStatements(this.db)
    this.storedSpanCount = this.statements.countSpans.get() as number
  }

  async init(): Promise<void> {}

  async insertBatch(appName: string, batch: { spans: RequestSpan[]; childSpans: ChildSpan[] }): Promise<InsertOutcome> {
    const statements = this.statements
    const refusedSpanIds: string[] = []
    const transaction = this.db.transaction(() => {
      let insertedSpanCount = 0
      for (const span of batch.spans) {
        const values = spanValues(appName, span)
        if (statements.insertSpanIfAbsent.run(values).changes === 1) insertedSpanCount += 1
        else if (statements.replaceSpan.run(values).changes === 0) refusedSpanIds.push(span.id)
      }
      this.insertChildSpans(appName, batch.childSpans)
      const storedSpanCount = this.storedSpanCount + insertedSpanCount
      const excess = storedSpanCount - this.retentionRows
      const removedForRows = excess > 0 ? this.dropOldest(excess) : 0
      return this.dropUntilWithinByteLimit(storedSpanCount - removedForRows)
    })
    this.storedSpanCount = transaction()
    return { refusedSpanIds }
  }

  private insertChildSpans(appName: string, childSpans: ChildSpan[]): void {
    const statements = this.statements
    const storedChildrenByParent = new Map<string, number | null>()
    for (const childSpan of childSpans) {
      const parentSpanId = childSpan.parentSpanId
      let storedChildren = storedChildrenByParent.get(parentSpanId)
      if (storedChildren === undefined) {
        const parentIsStored = statements.spanBelongsToApp.get(parentSpanId, appName) !== undefined
        storedChildren = parentIsStored ? (statements.countChildSpansOfParent.get(parentSpanId, appName) as number) : null
        storedChildrenByParent.set(parentSpanId, storedChildren)
      }
      if (storedChildren === null) continue
      if (storedChildren >= MAX_CHILD_SPANS_PER_PARENT && statements.childSpanExists.get(appName, childSpan.id) === undefined) continue
      const values = childSpanValues(appName, childSpan)
      if (statements.insertChildSpanIfAbsent.run(values).changes === 1) storedChildrenByParent.set(parentSpanId, storedChildren + 1)
      else statements.replaceChildSpan.run(values)
    }
  }

  private dropOldest(count: number): number {
    const removedIds = this.statements.dropOldestSpans.all(count) as string[]
    this.statements.dropChildSpansOfParents.run(JSON.stringify(removedIds))
    return removedIds.length
  }

  private storedBytes(): number {
    const usedPages = (this.statements.pageCount.get() as number) - (this.statements.freePageCount.get() as number)
    return usedPages * (this.statements.pageSize.get() as number)
  }

  private dropUntilWithinByteLimit(storedSpanCount: number): number {
    let remaining = storedSpanCount
    while (remaining > 0 && this.storedBytes() > this.maxStoredBytes) {
      const removed = this.dropOldest(Math.ceil(remaining * BYTE_LIMIT_PRUNE_SHARE))
      if (removed === 0) break
      remaining -= removed
    }
    return remaining
  }

  private readSpans(rows: IterableIterator<unknown>): RequestSpan[] {
    return this.readOwnedSpans(rows).map((owned) => owned.span)
  }

  private readOwnedSpans(rows: IterableIterator<unknown>): OwnedSpan[] {
    const spans: OwnedSpan[] = []
    let remainingPayloadBytes = this.maxPayloadBytesPerRead
    for (const row of rows as IterableIterator<SpanRow>) {
      const rowBytes = payloadBytes(row)
      if (rowBytes > remainingPayloadBytes) {
        spans.push({ appName: row.app_name, span: rowToSpan(withoutPayloads(row)) })
        remainingPayloadBytes = 0
      } else {
        spans.push({ appName: row.app_name, span: rowToSpan(row) })
        remainingPayloadBytes -= rowBytes
      }
    }
    return spans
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
    return this.readSpans(this.statements.recentSpans.iterate(limit))
  }

  async recentSpansByApp(limit: number): Promise<Map<string, RequestSpan[]>> {
    return spansGroupedByApp(this.readOwnedSpans(this.statements.recentSpans.iterate(limit)))
  }

  async spansByLoadRun(loadRunId: string, limit: number): Promise<RequestSpan[]> {
    return this.readSpans(this.statements.spansByLoadRun.iterate(loadRunId, limit))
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
      .iterate(...parameters, limit)
    return this.readSpans(rows)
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
    const childRows = this.statements.childSpansOfParent.all(id, MAX_CHILD_SPANS_PER_PARENT) as ChildSpanRow[]
    return { span: rowToSpan(row), childSpans: childRows.map(rowToChildSpan) }
  }

  async childSpansByParentIds(parentSpanIds: readonly string[]): Promise<Map<string, ChildSpan[]>> {
    const childrenByParent = new Map<string, ChildSpan[]>()
    let remainingRows = MAX_CHILD_SPANS_PER_READ
    let remainingBytes = this.maxPayloadBytesPerRead
    for (const parentSpanId of new Set(parentSpanIds)) {
      if (remainingRows <= 0 || remainingBytes <= 0) break
      const rows = this.statements.childSpansOfParent.all(parentSpanId, Math.min(MAX_CHILD_SPANS_PER_PARENT, remainingRows)) as ChildSpanRow[]
      if (rows.length === 0) continue
      childrenByParent.set(parentSpanId, rows.map(rowToChildSpan))
      remainingRows -= rows.length
      for (const row of rows) remainingBytes -= childContentBytes(row)
    }
    return childrenByParent
  }

  async routeStats(): Promise<RouteStats[]> {
    const groups = this.statements.routeGroups.all() as Array<{ app_name: string; route_pattern: string | null; method: string; count: number; errorCount: number }>
    const durationAtOffset = this.statements.durationAtOffset
    const percentileOf = (group: (typeof groups)[number], quantile: number): number => {
      const offset = Math.min(group.count - 1, Math.ceil(quantile * group.count) - 1)
      const duration = durationAtOffset.get(group.app_name, group.route_pattern, group.method, Math.max(0, offset)) as number | undefined
      return duration ?? 0
    }
    groups.sort((left, right) => right.count - left.count)
    return groups.map((group) => ({
      appName: group.app_name,
      routePattern: group.route_pattern,
      method: group.method,
      count: group.count,
      errorCount: group.errorCount,
      p50: percentileOf(group, 0.5),
      p95: percentileOf(group, 0.95),
      p99: percentileOf(group, 0.99)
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
