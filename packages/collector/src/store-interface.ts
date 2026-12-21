import type { ChildSpan, RequestSpan, RouteRegistryEntry } from '@apiscope/core'

export interface RouteStats {
  appName: string
  routePattern: string | null
  method: string
  count: number
  errorCount: number
  p50: number
  p95: number
  p99: number
}

export interface StoredLoadRun {
  id: string
  name: string
  startedAt: number
  scenarioJson: string
  resultJson: string
}

export interface StoredLoadRunSummary {
  id: string
  name: string
  startedAt: number
}

export type StatusClass = '1xx' | '2xx' | '3xx' | '4xx' | '5xx'

export interface SpanFilter {
  method?: string
  routePattern?: string
  statusClass?: StatusClass
  statusCode?: number
  minDurationMs?: number
  appName?: string
  pathContains?: string
  loadRunId?: string
  errorsOnly?: boolean
  before?: number
}

export interface InsertOutcome {
  refusedSpanIds: string[]
}

export interface SpanStore {
  readonly recoveredFromCorruption: boolean
  insertBatch(appName: string, batch: { spans: RequestSpan[]; childSpans: ChildSpan[] }): Promise<InsertOutcome | void>
  replaceRoutes(appName: string, routes: RouteRegistryEntry[]): Promise<void>
  listRoutes(): Promise<Array<{ appName: string } & RouteRegistryEntry>>
  recentSpans(limit: number): Promise<RequestSpan[]>
  recentSpansByApp(limit: number): Promise<Map<string, RequestSpan[]>>
  spansByLoadRun(loadRunId: string, limit: number): Promise<RequestSpan[]>
  searchSpans(filter: SpanFilter, limit: number): Promise<RequestSpan[]>
  clearSpans(): Promise<void>
  spanById(id: string): Promise<{ span: RequestSpan; childSpans: ChildSpan[] } | null>
  childSpansByParentIds(parentSpanIds: readonly string[]): Promise<Map<string, ChildSpan[]>>
  routeStats(): Promise<RouteStats[]>
  insertLoadRun(run: StoredLoadRun): Promise<void>
  listLoadRuns(): Promise<StoredLoadRunSummary[]>
  loadRunById(id: string): Promise<StoredLoadRun | null>
  init(): Promise<void>
  close(): Promise<void>
}
