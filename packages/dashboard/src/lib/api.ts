import type {
  DashboardApp,
  DependencyGraph,
  GeneratedScenario,
  InsightsResponse,
  RouteEntry,
  RouteStatsEntry,
  RunDetail,
  ReplayResult,
  RunSummary,
  Span,
  SpanDetail,
  SpanQuery,
  StoredProfile
} from './types'

async function errorMessageOf(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown }
    return typeof body.error === 'string' ? body.error : fallback
  } catch {
    return fallback
  }
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path)
  if (!response.ok) throw new Error(await errorMessageOf(response, `${path} failed with ${response.status}`))
  return (await response.json()) as T
}

async function sendJson<T>(method: string, path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!response.ok) throw new Error(await errorMessageOf(response, `${path} failed with ${response.status}`))
  return (await response.json()) as T
}

export function spanQueryParams(query: SpanQuery): URLSearchParams {
  const params = new URLSearchParams()
  for (const name of ['method', 'status', 'route', 'q', 'minDurationMs', 'app', 'loadRunId'] as const) {
    const value = query[name]?.trim()
    if (value !== undefined && value !== '') params.set(name, value)
  }
  if (query.errors === true) params.set('errors', 'true')
  return params
}

export function isSpanQueryEmpty(query: SpanQuery): boolean {
  return spanQueryParams(query).toString() === ''
}

export const api = {
  spans: (limit = 200) => getJson<Span[]>(`/api/spans?limit=${limit}`),
  spansByLoadRun: (loadRunId: string, limit = 200) =>
    getJson<Span[]>(`/api/spans?loadRunId=${encodeURIComponent(loadRunId)}&limit=${limit}`),
  searchSpans: (query: SpanQuery, limit = 500) => {
    const params = spanQueryParams(query)
    params.set('limit', String(limit))
    return getJson<Span[]>(`/api/spans?${params.toString()}`)
  },
  harUrl: (query: SpanQuery, baseUrl: string) => {
    const params = spanQueryParams(query)
    params.set('baseUrl', baseUrl)
    return `/api/spans.har?${params.toString()}`
  },
  clearSpans: async (): Promise<void> => {
    const response = await fetch('/api/spans', { method: 'DELETE', headers: { 'content-type': 'application/json' } })
    if (!response.ok) throw new Error(await errorMessageOf(response, `clearing spans failed with ${response.status}`))
  },
  replaySpan: (id: string, baseUrl: string) =>
    sendJson<ReplayResult>('POST', `/api/spans/${encodeURIComponent(id)}/replay`, { baseUrl }),
  apps: () => getJson<DashboardApp[]>('/api/apps'),
  spanById: (id: string) => getJson<SpanDetail>(`/api/spans/${encodeURIComponent(id)}`),
  routes: () => getJson<RouteEntry[]>('/api/routes'),
  routeStats: () => getJson<RouteStatsEntry[]>('/api/route-stats'),
  runs: () => getJson<RunSummary[]>('/api/load-runs'),
  runById: (id: string) => getJson<RunDetail>(`/api/load-runs/${encodeURIComponent(id)}`),
  meta: () => getJson<{ meta: unknown }>('/api/meta'),
  insights: () => getJson<InsightsResponse>('/api/insights'),
  startRun: (body: unknown) => sendJson<{ runId: string }>('POST', '/api/load-runs', body),
  startProfile: (appName: string, durationMs: number) =>
    sendJson<{ profileId: string }>('POST', '/api/profiles', { appName, durationMs }),
  profileById: (id: string) => getJson<StoredProfile>(`/api/profiles/${encodeURIComponent(id)}`),
  profilePprofUrl: (id: string) => `/api/profiles/${encodeURIComponent(id)}/pprof`,
  dependencies: () => getJson<DependencyGraph>('/api/dependencies'),
  scenario: (params: { baseUrl: string; windowMs?: number; shape?: 'steady' | 'ramp' }) => {
    const query = new URLSearchParams({ baseUrl: params.baseUrl })
    if (params.windowMs !== undefined) query.set('windowMs', String(params.windowMs))
    if (params.shape !== undefined) query.set('shape', params.shape)
    return getJson<GeneratedScenario>(`/api/scenario?${query.toString()}`)
  }
}
