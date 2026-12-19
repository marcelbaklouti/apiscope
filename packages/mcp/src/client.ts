export interface QuerySpansParams {
  limit?: number
  loadRunId?: string
}

export interface SearchSpansParams {
  limit?: number
  method?: string
  route?: string
  status?: string
  minDurationMs?: number
  app?: string
  pathContains?: string
  errorsOnly?: boolean
  before?: number
  loadRunId?: string
}

export interface StartLoadRunBody {
  scenario: unknown
  assertions?: unknown
}

export interface GenerateScenarioParams {
  baseUrl: string
  windowMs?: number
  shape?: string
}

export interface CollectorClient {
  listRoutes(): Promise<unknown[]>
  querySpans(params: QuerySpansParams): Promise<unknown[]>
  getSpan(id: string): Promise<unknown>
  startLoadRun(body: StartLoadRunBody): Promise<{ runId: string }>
  getRun(id: string): Promise<unknown>
  generateScenario(params: GenerateScenarioParams): Promise<unknown>
  searchSpans(params: SearchSpansParams): Promise<unknown[]>
  getInsights(): Promise<unknown>
  getRouteStats(): Promise<unknown[]>
  getDependencies(): Promise<unknown>
  replaySpan(id: string, baseUrl: string): Promise<unknown>
}

export interface CollectorClientOptions {
  token?: string
  headers?: Record<string, string>
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, init)
  const body: unknown = await response.json()
  if (!response.ok) {
    const message =
      typeof body === 'object' && body !== null && 'error' in body && typeof (body as { error: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `request to ${url} failed with status ${response.status}`
    throw new Error(message)
  }
  return body
}

export function createCollectorClient(baseUrl: string, options: CollectorClientOptions = {}): CollectorClient {
  const normalizedBaseUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
  const authenticationHeaders: Record<string, string> = {
    ...options.headers,
    ...(options.token === undefined || options.token === '' ? {} : { authorization: `Bearer ${options.token}` })
  }
  const get = (url: string) => fetchJson(url, { headers: authenticationHeaders })

  return {
    async listRoutes() {
      return get(`${normalizedBaseUrl}/api/routes`) as Promise<unknown[]>
    },
    async querySpans(params) {
      const searchParams = new URLSearchParams()
      if (params.limit !== undefined) searchParams.set('limit', String(params.limit))
      if (params.loadRunId !== undefined) searchParams.set('loadRunId', params.loadRunId)
      const query = searchParams.toString()
      return get(`${normalizedBaseUrl}/api/spans${query === '' ? '' : `?${query}`}`) as Promise<unknown[]>
    },
    async getSpan(id) {
      return get(`${normalizedBaseUrl}/api/spans/${encodeURIComponent(id)}`)
    },
    async startLoadRun(body) {
      return fetchJson(`${normalizedBaseUrl}/api/load-runs`, {
        method: 'POST',
        headers: { ...authenticationHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      }) as Promise<{ runId: string }>
    },
    async getRun(id) {
      return get(`${normalizedBaseUrl}/api/load-runs/${encodeURIComponent(id)}`)
    },
    async generateScenario(params) {
      const searchParams = new URLSearchParams({ baseUrl: params.baseUrl })
      if (params.windowMs !== undefined) searchParams.set('windowMs', String(params.windowMs))
      if (params.shape !== undefined) searchParams.set('shape', params.shape)
      return get(`${normalizedBaseUrl}/api/scenario?${searchParams.toString()}`)
    },
    async searchSpans(params) {
      const searchParams = new URLSearchParams()
      if (params.limit !== undefined) searchParams.set('limit', String(params.limit))
      if (params.method !== undefined) searchParams.set('method', params.method)
      if (params.route !== undefined) searchParams.set('route', params.route)
      if (params.status !== undefined) searchParams.set('status', params.status)
      if (params.minDurationMs !== undefined) searchParams.set('minDurationMs', String(params.minDurationMs))
      if (params.app !== undefined) searchParams.set('app', params.app)
      if (params.pathContains !== undefined) searchParams.set('q', params.pathContains)
      if (params.errorsOnly === true) searchParams.set('errors', 'true')
      if (params.before !== undefined) searchParams.set('before', String(params.before))
      if (params.loadRunId !== undefined) searchParams.set('loadRunId', params.loadRunId)
      const query = searchParams.toString()
      return get(`${normalizedBaseUrl}/api/spans${query === '' ? '' : `?${query}`}`) as Promise<unknown[]>
    },
    async getInsights() {
      return get(`${normalizedBaseUrl}/api/insights`)
    },
    async getRouteStats() {
      return get(`${normalizedBaseUrl}/api/route-stats`) as Promise<unknown[]>
    },
    async getDependencies() {
      return get(`${normalizedBaseUrl}/api/dependencies`)
    },
    async replaySpan(id, baseUrl) {
      return fetchJson(`${normalizedBaseUrl}/api/spans/${encodeURIComponent(id)}/replay`, {
        method: 'POST',
        headers: { ...authenticationHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ baseUrl })
      })
    }
  }
}
