import { createClient, type ClickHouseClient } from '@clickhouse/client'
import type { ChildSpan, RequestSpan, RouteRegistryEntry } from '@apiscope/core'
import type {
  RouteStats,
  SpanFilter,
  SpanStore,
  StoredLoadRun,
  StoredLoadRunSummary
} from '@apiscope/collector'
import { assertClickHouseIdentifier, assertRetentionDays, schemaStatements } from './schema'

export interface ClickHouseStoreOptions {
  url: string
  username?: string
  password?: string
  database?: string
  retentionDays?: number | null
  syncInserts?: boolean
}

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

function rowToSpan(row: SpanRow): RequestSpan {
  const span: RequestSpan = {
    id: row.id,
    traceId: row.trace_id,
    method: row.method,
    routePattern: row.route_pattern,
    actualPath: row.actual_path,
    statusCode: Number(row.status_code),
    timing: { start: Number(row.start_time), ttfb: row.ttfb === null ? null : Number(row.ttfb), duration: Number(row.duration) },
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
  db_row_count: number | string | null
}

function rowToChildSpan(row: ChildSpanRow): ChildSpan {
  const base = {
    id: row.id,
    parentSpanId: row.parent_span_id,
    traceId: row.trace_id,
    timing: { start: Number(row.start_time), ttfb: row.ttfb === null ? null : Number(row.ttfb), duration: Number(row.duration) },
    ...(row.error_json === null ? {} : { error: JSON.parse(row.error_json) })
  }
  if (row.kind === 'db') {
    return {
      ...base,
      kind: 'db' as const,
      system: row.db_system ?? '',
      statement: row.db_statement ?? '',
      operation: row.db_operation ?? '',
      target: row.db_target,
      rowCount: row.db_row_count === null ? null : Number(row.db_row_count)
    }
  }
  return {
    ...base,
    kind: 'fetch' as const,
    url: row.url ?? '',
    method: row.method ?? '',
    statusCode: row.status_code === null ? null : Number(row.status_code)
  }
}

const CHILD_SPAN_LOOKUP_CHUNK_SIZE = 500
const SPAN_ROW_LOOKUP_CHUNK_SIZE = 1000
const NEWEST_SPAN_WINDOWS_MS: Array<number | null> = [60_000, 600_000, 6_000_000, 60_000_000, 600_000_000, null]

type QueryParameters = Record<string, string | number>

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

interface SpanKey {
  start_time: number
  id: string
}

export class ClickHouseSpanStore implements SpanStore {
  readonly recoveredFromCorruption = false
  private readonly client: ClickHouseClient
  private readonly database: string
  private readonly retentionDays: number | null

  constructor(options: ClickHouseStoreOptions) {
    this.database = assertClickHouseIdentifier(options.database ?? 'apiscope', 'database')
    this.retentionDays = assertRetentionDays(options.retentionDays === undefined ? 30 : options.retentionDays)
    this.client = createClient({
      url: options.url,
      ...(options.username === undefined ? {} : { username: options.username }),
      ...(options.password === undefined ? {} : { password: options.password }),
      clickhouse_settings:
        options.syncInserts === true
          ? { async_insert: 0 }
          : { async_insert: 1, wait_for_async_insert: 0 }
    })
  }

  async init(): Promise<void> {
    for (const statement of schemaStatements(this.database, this.retentionDays)) {
      await this.client.command({ query: statement })
    }
  }

  async insertBatch(appName: string, batch: { spans: RequestSpan[]; childSpans: ChildSpan[] }): Promise<void> {
    if (batch.spans.length > 0) {
      await this.client.insert({
        table: `${this.database}.spans`,
        format: 'JSONEachRow',
        values: batch.spans.map((span) => ({
          id: span.id,
          trace_id: span.traceId,
          parent_span_id: span.parentSpanId ?? null,
          load_run_id: span.loadRunId ?? null,
          method: span.method,
          route_pattern: span.routePattern,
          actual_path: span.actualPath,
          status_code: span.statusCode,
          start_time: span.timing.start,
          ttfb: span.timing.ttfb,
          duration: span.timing.duration,
          framework: span.framework,
          runtime: span.runtime,
          error_json: span.error === undefined ? null : JSON.stringify(span.error),
          request_json: span.request === undefined ? null : JSON.stringify(span.request),
          response_json: span.response === undefined ? null : JSON.stringify(span.response),
          app_name: appName
        }))
      })
    }
    if (batch.childSpans.length > 0) {
      await this.client.insert({
        table: `${this.database}.child_spans`,
        format: 'JSONEachRow',
        values: batch.childSpans.map((child) => ({
          id: child.id,
          parent_span_id: child.parentSpanId,
          trace_id: child.traceId,
          kind: child.kind,
          url: child.kind === 'fetch' ? child.url : null,
          method: child.kind === 'fetch' ? child.method : null,
          status_code: child.kind === 'fetch' ? child.statusCode : null,
          start_time: child.timing.start,
          ttfb: child.timing.ttfb,
          duration: child.timing.duration,
          error_json: child.error === undefined ? null : JSON.stringify(child.error),
          db_system: child.kind === 'db' ? child.system : null,
          db_statement: child.kind === 'db' ? child.statement : null,
          db_operation: child.kind === 'db' ? child.operation : null,
          db_target: child.kind === 'db' ? child.target : null,
          db_row_count: child.kind === 'db' ? child.rowCount : null
        }))
      })
    }
  }

  async replaceRoutes(appName: string, routes: RouteRegistryEntry[]): Promise<void> {
    await this.client.command({
      query: `ALTER TABLE ${this.database}.routes DELETE WHERE app_name = {appName:String}`,
      query_params: { appName }
    })
    if (routes.length > 0) {
      await this.client.insert({
        table: `${this.database}.routes`,
        format: 'JSONEachRow',
        values: routes.map((route) => ({
          app_name: appName,
          method: route.method,
          pattern: route.pattern,
          source_file: route.sourceFile ?? null
        }))
      })
    }
  }

  async listRoutes(): Promise<Array<{ appName: string } & RouteRegistryEntry>> {
    const result = await this.client.query({
      query: `SELECT app_name, method, pattern, source_file FROM ${this.database}.routes FINAL ORDER BY app_name, pattern, method`,
      format: 'JSONEachRow'
    })
    const rows = (await result.json()) as Array<{ app_name: string; method: string; pattern: string; source_file: string | null }>
    return rows.map((row) => {
      const entry: { appName: string } & RouteRegistryEntry = { appName: row.app_name, method: row.method, pattern: row.pattern }
      if (row.source_file !== null) entry.sourceFile = row.source_file
      return entry
    })
  }

  async recentSpans(limit: number): Promise<RequestSpan[]> {
    return this.newestSpans([], {}, limit, undefined)
  }

  async spansByLoadRun(loadRunId: string, limit: number): Promise<RequestSpan[]> {
    return this.newestSpans(['load_run_id = {loadRunId:String}'], { loadRunId }, limit, undefined)
  }

  private async latestStartTime(): Promise<number | null> {
    const result = await this.client.query({
      query: `SELECT max(start_time) AS latest, count() AS total FROM ${this.database}.spans`,
      format: 'JSONEachRow'
    })
    const rows = (await result.json()) as Array<{ latest: number; total: string | number }>
    const first = rows[0]
    if (first === undefined || Number(first.total) === 0) return null
    return Number(first.latest)
  }

  private async newestSpans(conditions: string[], queryParams: QueryParameters, limit: number, before: number | undefined): Promise<RequestSpan[]> {
    if (limit <= 0) return []
    const latestStored = await this.latestStartTime()
    if (latestStored === null) return []
    const latest = before === undefined ? latestStored : Math.min(latestStored, before)
    for (const windowMs of NEWEST_SPAN_WINDOWS_MS) {
      const windowConditions = windowMs === null ? conditions : [...conditions, 'start_time >= {windowLowerBound:Float64}']
      const whereClause = windowConditions.length === 0 ? '' : `WHERE ${windowConditions.join(' AND ')}`
      const keyResult = await this.client.query({
        query: `SELECT start_time, id FROM ${this.database}.spans ${whereClause} ORDER BY start_time DESC, id DESC LIMIT {limit:UInt32}`,
        query_params: windowMs === null ? { ...queryParams, limit } : { ...queryParams, limit, windowLowerBound: latest - windowMs },
        format: 'JSONEachRow'
      })
      const keys = (await keyResult.json()) as SpanKey[]
      if (keys.length < limit && windowMs !== null) continue
      return this.spansForKeys(keys)
    }
    return []
  }

  private async spansForKeys(keys: SpanKey[]): Promise<RequestSpan[]> {
    if (keys.length === 0) return []
    const rowsById = new Map<string, SpanRow>()
    for (let offset = 0; offset < keys.length; offset += SPAN_ROW_LOOKUP_CHUNK_SIZE) {
      const chunk = keys.slice(offset, offset + SPAN_ROW_LOOKUP_CHUNK_SIZE)
      let earliest = Number.POSITIVE_INFINITY
      let latest = Number.NEGATIVE_INFINITY
      for (const key of chunk) {
        const startTime = Number(key.start_time)
        if (startTime < earliest) earliest = startTime
        if (startTime > latest) latest = startTime
      }
      const result = await this.client.query({
        query: `SELECT * FROM ${this.database}.spans
          WHERE id IN {ids:Array(String)} AND start_time >= {earliest:Float64} AND start_time <= {latest:Float64}`,
        query_params: { ids: chunk.map((key) => key.id), earliest, latest },
        format: 'JSONEachRow'
      })
      for (const row of (await result.json()) as SpanRow[]) rowsById.set(`${Number(row.start_time)}\u0000${row.id}`, row)
    }
    const spans: RequestSpan[] = []
    for (const key of keys) {
      const row = rowsById.get(`${Number(key.start_time)}\u0000${key.id}`)
      if (row !== undefined) spans.push(rowToSpan(row))
    }
    return spans
  }

  async searchSpans(filter: SpanFilter, limit: number): Promise<RequestSpan[]> {
    const conditions: string[] = []
    const queryParams: QueryParameters = {}
    if (filter.method !== undefined) {
      conditions.push('method = {method:String}')
      queryParams.method = filter.method
    }
    if (filter.routePattern !== undefined) {
      conditions.push('route_pattern = {routePattern:String}')
      queryParams.routePattern = filter.routePattern
    }
    if (filter.statusClass !== undefined) {
      const lowerBound = Number(filter.statusClass[0]) * 100
      conditions.push('status_code >= {statusLowerBound:UInt16} AND status_code < {statusUpperBound:UInt16}')
      queryParams.statusLowerBound = lowerBound
      queryParams.statusUpperBound = lowerBound + 100
    }
    if (filter.statusCode !== undefined) {
      conditions.push('status_code = {statusCode:UInt16}')
      queryParams.statusCode = filter.statusCode
    }
    if (filter.minDurationMs !== undefined) {
      conditions.push('duration >= {minDurationMs:Float64}')
      queryParams.minDurationMs = filter.minDurationMs
    }
    if (filter.appName !== undefined) {
      conditions.push('app_name = {appName:String}')
      queryParams.appName = filter.appName
    }
    if (filter.pathContains !== undefined && filter.pathContains !== '') {
      conditions.push('actual_path LIKE {pathPattern:String}')
      queryParams.pathPattern = `%${escapeLikePattern(filter.pathContains)}%`
    }
    if (filter.loadRunId !== undefined) {
      conditions.push('load_run_id = {loadRunId:String}')
      queryParams.loadRunId = filter.loadRunId
    }
    if (filter.errorsOnly === true) conditions.push('(status_code >= 500 OR error_json IS NOT NULL)')
    if (filter.before !== undefined) {
      conditions.push('start_time < {before:Float64}')
      queryParams.before = filter.before
    }
    return this.newestSpans(conditions, queryParams, limit, filter.before)
  }

  async clearSpans(): Promise<void> {
    await this.client.command({ query: `TRUNCATE TABLE IF EXISTS ${this.database}.child_spans` })
    await this.client.command({ query: `TRUNCATE TABLE IF EXISTS ${this.database}.spans` })
  }

  async spanById(id: string): Promise<{ span: RequestSpan; childSpans: ChildSpan[] } | null> {
    const spanResult = await this.client.query({
      query: `SELECT * FROM ${this.database}.spans WHERE id = {id:String} LIMIT 1`,
      query_params: { id },
      format: 'JSONEachRow'
    })
    const spanRows = (await spanResult.json()) as SpanRow[]
    const first = spanRows[0]
    if (first === undefined) return null
    const childResult = await this.client.query({
      query: `SELECT * FROM ${this.database}.child_spans WHERE parent_span_id = {id:String} ORDER BY start_time ASC`,
      query_params: { id },
      format: 'JSONEachRow'
    })
    const childRows = (await childResult.json()) as ChildSpanRow[]
    const childSpans = childRows.map(rowToChildSpan)
    return { span: rowToSpan(first), childSpans }
  }

  async childSpansByParentIds(parentSpanIds: readonly string[]): Promise<Map<string, ChildSpan[]>> {
    const childrenByParent = new Map<string, ChildSpan[]>()
    for (let offset = 0; offset < parentSpanIds.length; offset += CHILD_SPAN_LOOKUP_CHUNK_SIZE) {
      const chunk = parentSpanIds.slice(offset, offset + CHILD_SPAN_LOOKUP_CHUNK_SIZE)
      const result = await this.client.query({
        query: `SELECT * FROM ${this.database}.child_spans WHERE parent_span_id IN {ids:Array(String)} ORDER BY parent_span_id, start_time ASC`,
        query_params: { ids: chunk },
        format: 'JSONEachRow'
      })
      const rows = (await result.json()) as ChildSpanRow[]
      for (const row of rows) {
        const siblings = childrenByParent.get(row.parent_span_id)
        if (siblings === undefined) childrenByParent.set(row.parent_span_id, [rowToChildSpan(row)])
        else siblings.push(rowToChildSpan(row))
      }
    }
    return childrenByParent
  }

  async routeStats(): Promise<RouteStats[]> {
    const result = await this.client.query({
      query: `SELECT route_pattern AS routePattern, method,
        count() AS count,
        countIf(status_code >= 500) AS errorCount,
        quantiles(0.5, 0.95, 0.99)(duration) AS percentiles
        FROM ${this.database}.spans GROUP BY route_pattern, method ORDER BY count DESC`,
      format: 'JSONEachRow'
    })
    const rows = (await result.json()) as Array<{
      routePattern: string | null
      method: string
      count: string
      errorCount: string
      percentiles: number[]
    }>
    return rows.map((row) => ({
      routePattern: row.routePattern,
      method: row.method,
      count: Number(row.count),
      errorCount: Number(row.errorCount),
      p50: Number(row.percentiles[0] ?? 0),
      p95: Number(row.percentiles[1] ?? 0),
      p99: Number(row.percentiles[2] ?? 0)
    }))
  }

  async insertLoadRun(run: StoredLoadRun): Promise<void> {
    await this.client.insert({
      table: `${this.database}.load_runs`,
      format: 'JSONEachRow',
      values: [{ id: run.id, name: run.name, started_at: run.startedAt, scenario_json: run.scenarioJson, result_json: run.resultJson }]
    })
  }

  async listLoadRuns(): Promise<StoredLoadRunSummary[]> {
    const result = await this.client.query({
      query: `SELECT id, name, started_at AS startedAt FROM ${this.database}.load_runs ORDER BY started_at DESC`,
      format: 'JSONEachRow'
    })
    const rows = (await result.json()) as Array<{ id: string; name: string; startedAt: string }>
    return rows.map((row) => ({ id: row.id, name: row.name, startedAt: Number(row.startedAt) }))
  }

  async loadRunById(id: string): Promise<StoredLoadRun | null> {
    const result = await this.client.query({
      query: `SELECT id, name, started_at AS startedAt, scenario_json AS scenarioJson, result_json AS resultJson FROM ${this.database}.load_runs WHERE id = {id:String} LIMIT 1`,
      query_params: { id },
      format: 'JSONEachRow'
    })
    const rows = (await result.json()) as Array<{ id: string; name: string; startedAt: string; scenarioJson: string; resultJson: string }>
    const row = rows[0]
    if (row === undefined) return null
    return { id: row.id, name: row.name, startedAt: Number(row.startedAt), scenarioJson: row.scenarioJson, resultJson: row.resultJson }
  }

  async close(): Promise<void> {
    await this.client.close()
  }
}
