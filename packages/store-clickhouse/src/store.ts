import { createClient, type ClickHouseClient } from '@clickhouse/client'
import type { ChildSpan, RequestSpan, RouteRegistryEntry } from '@apiscope/core'
import {
  spansGroupedByApp,
  type OwnedSpan,
  type RouteStats,
  type SpanFilter,
  type SpanStore,
  type StoredLoadRun,
  type StoredLoadRunSummary
} from '@apiscope/collector'
import {
  assertClickHouseIdentifier,
  assertRetentionDays,
  isPartitionedByStartTime,
  retentionMigrationStatements,
  schemaStatements,
  storedRetentionDays,
  type StoredTableDefinition
} from './schema'

export interface ClickHouseStoreOptions {
  url: string
  username?: string
  password?: string
  database?: string
  retentionDays?: number | null
  syncInserts?: boolean
  maxPayloadBytesPerRead?: number
}

interface SpanRow {
  app_name: string
  received_at: number | string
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

type QueryParameters = Record<string, string | number | string[] | number[]>

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

interface SpanKey {
  start_time: number
  id: string
  app_name: string
  received_at: number | string
}

interface OwnedSpanId {
  id: string
  appName: string
}

const MAX_ID_LIST_BYTES = 100_000
const ESCAPED_CHARACTER_BYTES = 3
const LIST_SEPARATOR_BYTES = 4

function listedBytes(value: string): number {
  const escapedCharacters = value.match(/[\\'\t\n\r\0\b\f]/g)?.length ?? 0
  return Buffer.byteLength(value) + escapedCharacters * ESCAPED_CHARACTER_BYTES + LIST_SEPARATOR_BYTES
}

function chunksOfListSize<Entry>(entries: Entry[], maxEntries: number, textsOf: (entry: Entry) => string[]): Entry[][] {
  const chunks: Entry[][] = []
  let chunk: Entry[] = []
  let chunkBytes = 0
  for (const entry of entries) {
    const entryBytes = Math.max(...textsOf(entry).map(listedBytes))
    if (chunk.length > 0 && (chunk.length >= maxEntries || chunkBytes + entryBytes > MAX_ID_LIST_BYTES)) {
      chunks.push(chunk)
      chunk = []
      chunkBytes = 0
    }
    chunk.push(entry)
    chunkBytes += entryBytes
  }
  if (chunk.length > 0) chunks.push(chunk)
  return chunks
}

type TableName = 'spans' | 'child_spans'

const MAX_CHILD_SPANS_PER_PARENT = 2000
const MAX_CHILD_SPANS_PER_READ = 100_000
const MAX_PAYLOAD_BYTES_PER_READ = 16 * 1024 * 1024
const MAX_ROUTE_STATS_PER_APP = 1000
const MAX_ROUTE_STATS = 10_000
const MAX_RESULT_ROWS = 200_000
const MAX_REMEMBERED_OWNERS = 20_000
const FUTURE_START_TOLERANCE_MS = 5 * 60 * 1000
const DUPLICATE_KEY_ALLOWANCE = 4
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_REMEMBERED_WRITERS = 200_000
const MAX_START_AGE_WITHOUT_RETENTION_DAYS = 400

function spanVersionKey(row: { id: string; app_name: string; received_at: number | string }): string {
  return `${row.received_at}\u0000${row.app_name}\u0000${row.id}`
}

function latestKeyOfOwner(keys: SpanKey[]): SpanKey[] {
  const ownerKeyById = new Map<string, SpanKey>()
  for (const key of keys) {
    const owner = ownerKeyById.get(key.id)
    if (owner === undefined || Number(key.received_at) < Number(owner.received_at)) ownerKeyById.set(key.id, key)
  }
  const latestById = new Map<string, SpanKey>()
  for (const key of keys) {
    if (key.app_name !== ownerKeyById.get(key.id)?.app_name) continue
    const latest = latestById.get(key.id)
    if (latest === undefined || Number(key.received_at) > Number(latest.received_at)) latestById.set(key.id, key)
  }
  return keys.filter((key) => latestById.get(key.id) === key)
}

function storedRowCount(rowCount: number | null): number | null {
  if (rowCount === null) return null
  const rounded = Math.round(rowCount)
  return Number.isSafeInteger(rounded) ? rounded : null
}

function payloadBytes(row: SpanRow): number {
  return [row.request_json, row.response_json, row.error_json].reduce((total, text) => total + Buffer.byteLength(text ?? '', 'utf8'), 0)
}

const payloadBytesExpression = `length(ifNull(request_json, '')) + length(ifNull(response_json, '')) + length(ifNull(error_json, ''))`
const childContentBytesExpression = `length(ifNull(url, '')) + length(ifNull(db_statement, '')) + length(ifNull(error_json, ''))`

export class ClickHouseSpanStore implements SpanStore {
  readonly recoveredFromCorruption = false
  private readonly client: ClickHouseClient
  private readonly database: string
  private readonly retentionDays: number | null
  private readonly maxPayloadBytesPerRead: number
  private readonly ownerBySpanId = new Map<string, string>()
  private readonly writerBySpanId = new Map<string, string>()
  private readonly startTimePartitions = new Map<TableName, { retentionDays: number | null }>()
  private lastReceivedAt = 0

  constructor(options: ClickHouseStoreOptions) {
    this.database = assertClickHouseIdentifier(options.database ?? 'apiscope', 'database')
    this.retentionDays = assertRetentionDays(options.retentionDays === undefined ? 30 : options.retentionDays)
    this.maxPayloadBytesPerRead = options.maxPayloadBytesPerRead ?? MAX_PAYLOAD_BYTES_PER_READ
    this.client = createClient({
      url: options.url,
      use_multipart_params_auto: true,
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
    const tables = await this.selectRows<StoredTableDefinition>(
      `SELECT name, partition_key, create_table_query FROM system.tables WHERE database = {database:String} AND name IN ('spans', 'child_spans')`,
      { database: this.database }
    )
    for (const statement of retentionMigrationStatements(this.database, tables)) {
      await this.client.command({ query: statement })
    }
    for (const table of tables) {
      if (isPartitionedByStartTime(table)) this.startTimePartitions.set(table.name as TableName, { retentionDays: storedRetentionDays(table) })
    }
  }

  private async selectRows<Row>(query: string, queryParams: QueryParameters = {}): Promise<Row[]> {
    const result = await this.client.query({
      query,
      query_params: queryParams,
      format: 'JSONEachRow',
      clickhouse_settings: { max_result_rows: String(MAX_RESULT_ROWS), result_overflow_mode: 'break' }
    })
    return (await result.json()) as Row[]
  }

  private async insertRows(table: TableName, rows: Array<{ start_time: number }>): Promise<void> {
    const startTimePartition = this.startTimePartitions.get(table)
    if (startTimePartition === undefined) {
      if (rows.length > 0) await this.client.insert({ table: `${this.database}.${table}`, format: 'JSONEachRow', values: rows })
      return
    }
    const { retentionDays } = startTimePartition
    const earliestRetained = Date.now() - ((retentionDays ?? MAX_START_AGE_WITHOUT_RETENTION_DAYS) + 1) * DAY_MS
    const retained = rows.filter((row) => row.start_time >= earliestRetained)
    if (retained.length === 0) return
    await this.client.insert({
      table: `${this.database}.${table}`,
      format: 'JSONEachRow',
      values: retained,
      clickhouse_settings: { max_partitions_per_insert_block: '0' }
    })
  }

  private nextReceivedAt(): number {
    this.lastReceivedAt = Math.max(Date.now() * 1000, this.lastReceivedAt + 1)
    return this.lastReceivedAt
  }

  private rememberOwner(spanId: string, appName: string): void {
    this.ownerBySpanId.delete(spanId)
    this.ownerBySpanId.set(spanId, appName)
    if (this.ownerBySpanId.size <= MAX_REMEMBERED_OWNERS * 2) return
    let excess = this.ownerBySpanId.size - MAX_REMEMBERED_OWNERS
    for (const oldestSpanId of this.ownerBySpanId.keys()) {
      if (excess === 0) return
      this.ownerBySpanId.delete(oldestSpanId)
      excess -= 1
    }
  }

  async insertBatch(appName: string, batch: { spans: RequestSpan[]; childSpans: ChildSpan[] }): Promise<{ refusedSpanIds: string[] }> {
    const receivedAt = this.nextReceivedAt()
    const refusedSpanIds = this.refusedSpanIds(appName, batch.spans)
    const refused = new Set(refusedSpanIds)
    await this.insertRows(
      'spans',
      batch.spans.filter((span) => !refused.has(span.id)).map((span) => ({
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
        app_name: appName,
        received_at: receivedAt
      }))
    )
    await this.insertRows(
      'child_spans',
      batch.childSpans.filter((child) => !refused.has(child.parentSpanId)).map((child) => ({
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
        db_row_count: child.kind === 'db' ? storedRowCount(child.rowCount) : null,
        app_name: appName
      }))
    )
    return { refusedSpanIds }
  }

  private refusedSpanIds(appName: string, spans: RequestSpan[]): string[] {
    const refusedSpanIds: string[] = []
    for (const { id } of spans) {
      const writer = this.writerBySpanId.get(id)
      if (writer === undefined) this.writerBySpanId.set(id, appName)
      else if (writer !== appName) refusedSpanIds.push(id)
    }
    let excess = this.writerBySpanId.size - MAX_REMEMBERED_WRITERS
    for (const oldestSpanId of this.writerBySpanId.keys()) {
      if (excess <= 0) break
      this.writerBySpanId.delete(oldestSpanId)
      excess -= 1
    }
    return refusedSpanIds
  }

  async replaceRoutes(appName: string, routes: RouteRegistryEntry[]): Promise<void> {
    await this.client.command({
      query: `ALTER TABLE ${this.database}.routes DELETE WHERE app_name = {appName:String}`,
      query_params: { appName },
      clickhouse_settings: { mutations_sync: '1' }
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
    const rows = await this.selectRows<{ app_name: string; method: string; pattern: string; source_file: string | null }>(
      `SELECT app_name, method, pattern, source_file FROM ${this.database}.routes FINAL ORDER BY app_name, pattern, method`
    )
    return rows.map((row) => {
      const entry: { appName: string } & RouteRegistryEntry = { appName: row.app_name, method: row.method, pattern: row.pattern }
      if (row.source_file !== null) entry.sourceFile = row.source_file
      return entry
    })
  }

  async recentSpans(limit: number): Promise<RequestSpan[]> {
    return this.newestSpans([], {}, limit, undefined)
  }

  async recentSpansByApp(limit: number): Promise<Map<string, RequestSpan[]>> {
    return spansGroupedByApp(await this.newestOwnedSpans([], {}, limit, undefined))
  }

  async spansByLoadRun(loadRunId: string, limit: number): Promise<RequestSpan[]> {
    return this.newestSpans(['load_run_id = {loadRunId:String}'], { loadRunId }, limit, undefined)
  }

  private async latestStartTime(horizon: number): Promise<number | null> {
    const [first] = await this.selectRows<{ latest: number; total: string | number }>(
      `SELECT max(start_time) AS latest, count() AS total FROM ${this.database}.spans WHERE start_time <= {horizon:Float64}`,
      { horizon }
    )
    return first === undefined || Number(first.total) === 0 ? null : Number(first.latest)
  }

  private async newestSpans(conditions: string[], queryParams: QueryParameters, limit: number, before: number | undefined): Promise<RequestSpan[]> {
    return (await this.newestOwnedSpans(conditions, queryParams, limit, before)).map((owned) => owned.span)
  }

  private async newestOwnedSpans(conditions: string[], queryParams: QueryParameters, limit: number, before: number | undefined): Promise<OwnedSpan[]> {
    if (limit <= 0) return []
    const horizon = Date.now() + FUTURE_START_TOLERANCE_MS
    const latestStored = await this.latestStartTime(horizon)
    if (latestStored === null) return []
    const latest = before === undefined ? latestStored : Math.min(latestStored, before)
    const keyLimit = limit * DUPLICATE_KEY_ALLOWANCE
    for (const windowMs of NEWEST_SPAN_WINDOWS_MS) {
      const windowConditions = ['start_time <= {horizon:Float64}', ...conditions, ...(windowMs === null ? [] : ['start_time >= {windowLowerBound:Float64}'])]
      const windowParams = windowMs === null ? {} : { windowLowerBound: latest - windowMs }
      const keys = await this.selectRows<SpanKey>(
        `SELECT start_time, id, app_name, received_at FROM ${this.database}.spans
          WHERE ${windowConditions.join(' AND ')} ORDER BY start_time DESC, id DESC LIMIT {keyLimit:UInt32}`,
        { ...queryParams, ...windowParams, horizon, keyLimit }
      )
      const uniqueKeys = latestKeyOfOwner(keys)
      if (uniqueKeys.length < limit && keys.length < keyLimit && windowMs !== null) continue
      return this.spansForKeys(uniqueKeys.slice(0, limit))
    }
    return []
  }

  private async spansForKeys(keys: SpanKey[]): Promise<OwnedSpan[]> {
    const spans: OwnedSpan[] = []
    let remainingPayloadBytes = this.maxPayloadBytesPerRead
    for (const chunk of chunksOfListSize(keys, SPAN_ROW_LOOKUP_CHUNK_SIZE, (key) => [key.id])) {
      let earliest = Number.POSITIVE_INFINITY
      let latest = Number.NEGATIVE_INFINITY
      for (const key of chunk) {
        const startTime = Number(key.start_time)
        if (startTime < earliest) earliest = startTime
        if (startTime > latest) latest = startTime
      }
      const rows = await this.selectRows<SpanRow>(
        `SELECT * EXCEPT (running_payload_bytes) REPLACE (
            if(running_payload_bytes > {payloadLimit:UInt64}, NULL, request_json) AS request_json,
            if(running_payload_bytes > {payloadLimit:UInt64}, NULL, response_json) AS response_json,
            if(running_payload_bytes > {payloadLimit:UInt64} AND error_json IS NOT NULL,
              toJSONString(map('message', JSONExtractString(ifNull(error_json, ''), 'message'))), error_json) AS error_json
          )
          FROM (
            SELECT *, sum(${payloadBytesExpression}) OVER (ORDER BY start_time DESC, id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_payload_bytes
            FROM (
              SELECT * FROM ${this.database}.spans
              WHERE id IN {ids:Array(String)} AND received_at IN {receivedAts:Array(Int64)} AND start_time >= {earliest:Float64} AND start_time <= {latest:Float64}
              LIMIT 1 BY id, app_name, received_at
            )
          )`,
        {
          ids: chunk.map((key) => key.id),
          receivedAts: [...new Set(chunk.map((key) => Number(key.received_at)))],
          earliest,
          latest,
          payloadLimit: Math.max(0, remainingPayloadBytes)
        }
      )
      const rowsByVersion = new Map(rows.map((row) => [spanVersionKey(row), row]))
      for (const key of chunk) {
        const row = rowsByVersion.get(spanVersionKey(key))
        if (row === undefined) continue
        this.rememberOwner(row.id, row.app_name)
        remainingPayloadBytes -= payloadBytes(row)
        spans.push({ appName: row.app_name, span: rowToSpan(row) })
      }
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
    this.ownerBySpanId.clear()
    await this.client.command({ query: `TRUNCATE TABLE IF EXISTS ${this.database}.child_spans` })
    await this.client.command({ query: `TRUNCATE TABLE IF EXISTS ${this.database}.spans` })
  }

  async spanById(id: string): Promise<{ span: RequestSpan; childSpans: ChildSpan[] } | null> {
    const [row] = await this.selectRows<SpanRow>(
      `SELECT * FROM ${this.database}.spans
        WHERE id = {id:String} AND app_name = (SELECT argMin(app_name, received_at) FROM ${this.database}.spans WHERE id = {id:String})
        ORDER BY received_at DESC LIMIT 1`,
      { id }
    )
    if (row === undefined) return null
    this.rememberOwner(id, row.app_name)
    const childrenByParent = await this.childSpansOfOwnedSpans([{ id, appName: row.app_name }])
    return { span: rowToSpan(row), childSpans: childrenByParent.get(id) ?? [] }
  }

  async childSpansByParentIds(parentSpanIds: readonly string[]): Promise<Map<string, ChildSpan[]>> {
    return this.childSpansOfOwnedSpans(await this.ownersOf([...new Set(parentSpanIds)]))
  }

  private async ownersOf(spanIds: string[]): Promise<OwnedSpanId[]> {
    const owners = new Map<string, string>()
    const unknownIds: string[] = []
    for (const id of spanIds) {
      const appName = this.ownerBySpanId.get(id)
      if (appName === undefined) unknownIds.push(id)
      else owners.set(id, appName)
    }
    for (const ids of chunksOfListSize(unknownIds, CHILD_SPAN_LOOKUP_CHUNK_SIZE, (id) => [id])) {
      const rows = await this.selectRows<{ id: string; owner: string }>(
        `SELECT id, argMin(app_name, received_at) AS owner FROM ${this.database}.spans WHERE id IN {ids:Array(String)} GROUP BY id`,
        { ids }
      )
      for (const row of rows) owners.set(row.id, row.owner)
    }
    return spanIds.flatMap((id) => {
      const appName = owners.get(id)
      return appName === undefined ? [] : [{ id, appName }]
    })
  }

  private async childSpansOfOwnedSpans(parents: OwnedSpanId[]): Promise<Map<string, ChildSpan[]>> {
    const childrenByParent = new Map<string, ChildSpan[]>()
    let remainingRows = MAX_CHILD_SPANS_PER_READ
    let remainingBytes = this.maxPayloadBytesPerRead
    for (const chunk of chunksOfListSize(parents, CHILD_SPAN_LOOKUP_CHUNK_SIZE, (parent) => [parent.id, parent.appName])) {
      if (remainingRows <= 0 || remainingBytes <= 0) break
      const rows = await this.selectRows<ChildSpanRow & { running_content_bytes: number | string }>(
        `SELECT * FROM (
            SELECT *, sum(${childContentBytesExpression}) OVER (ORDER BY parent_span_id, start_time, id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_content_bytes
            FROM (
              SELECT * FROM (
                SELECT * FROM ${this.database}.child_spans
                WHERE parent_span_id IN {ids:Array(String)}
                  AND (app_name = '' OR app_name = transform(parent_span_id, {ids:Array(String)}, {appNames:Array(String)}, ''))
                ORDER BY parent_span_id, start_time, id
                LIMIT 1 BY parent_span_id, id
              )
              ORDER BY parent_span_id, start_time, id
              LIMIT {rowsPerParent:UInt32} BY parent_span_id
              LIMIT {rowLimit:UInt32}
            )
          )
          WHERE running_content_bytes <= {contentLimit:UInt64}
          ORDER BY parent_span_id, start_time, id`,
        {
          ids: chunk.map((parent) => parent.id),
          appNames: chunk.map((parent) => parent.appName),
          rowsPerParent: MAX_CHILD_SPANS_PER_PARENT,
          rowLimit: remainingRows,
          contentLimit: remainingBytes
        }
      )
      for (const row of rows) {
        const siblings = childrenByParent.get(row.parent_span_id)
        if (siblings === undefined) childrenByParent.set(row.parent_span_id, [rowToChildSpan(row)])
        else siblings.push(rowToChildSpan(row))
      }
      remainingRows -= rows.length
      remainingBytes -= Number(rows.at(-1)?.running_content_bytes ?? 0)
    }
    return childrenByParent
  }

  async routeStats(): Promise<RouteStats[]> {
    const rows = await this.selectRows<{
      appName: string
      routePattern: string | null
      method: string
      count: string
      errorCount: string
      percentiles: number[]
    }>(
      `SELECT app_name AS appName, route_pattern AS routePattern, method,
        count() AS count,
        countIf(status_code >= 500) AS errorCount,
        quantiles(0.5, 0.95, 0.99)(duration) AS percentiles
        FROM ${this.database}.spans GROUP BY app_name, route_pattern, method
        ORDER BY count DESC LIMIT ${MAX_ROUTE_STATS_PER_APP} BY app_name LIMIT ${MAX_ROUTE_STATS}`
    )
    return rows.map((row) => ({
      appName: row.appName,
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
    const rows = await this.selectRows<{ id: string; name: string; startedAt: string }>(
      `SELECT id, name, started_at AS startedAt FROM ${this.database}.load_runs ORDER BY started_at DESC`
    )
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
