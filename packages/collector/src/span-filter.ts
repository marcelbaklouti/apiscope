import type { SpanFilter, StatusClass } from './store-interface'

const statusClasses = new Set<string>(['1xx', '2xx', '3xx', '4xx', '5xx'])
const MAX_FILTER_VALUE_LENGTH = 2048

export type SpanFilterParseResult = { ok: true; filter: SpanFilter } | { ok: false; error: string }

function parseNonNegativeNumber(value: string, name: string): number | string {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : `${name} must be a non-negative number`
}

export function parseSpanFilter(searchParams: URLSearchParams): SpanFilterParseResult {
  const filter: SpanFilter = {}
  for (const [name, value] of searchParams) {
    if (value.length > MAX_FILTER_VALUE_LENGTH) return { ok: false, error: `${name} is too long` }
  }
  const method = searchParams.get('method')
  if (method !== null && method !== '') filter.method = method.toUpperCase()
  const route = searchParams.get('route')
  if (route !== null && route !== '') filter.routePattern = route
  const status = searchParams.get('status')
  if (status !== null && status !== '') {
    const normalized = status.toLowerCase()
    if (statusClasses.has(normalized)) filter.statusClass = normalized as StatusClass
    else if (/^[1-5]\d\d$/.test(normalized)) filter.statusCode = Number(normalized)
    else return { ok: false, error: 'status must be a status code (e.g. 404) or a class (1xx-5xx)' }
  }
  const minDuration = searchParams.get('minDurationMs')
  if (minDuration !== null && minDuration !== '') {
    const parsed = parseNonNegativeNumber(minDuration, 'minDurationMs')
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    filter.minDurationMs = parsed
  }
  const app = searchParams.get('app')
  if (app !== null && app !== '') filter.appName = app
  const pathQuery = searchParams.get('q')
  if (pathQuery !== null && pathQuery !== '') filter.pathContains = pathQuery
  const loadRunId = searchParams.get('loadRunId')
  if (loadRunId !== null && loadRunId !== '') filter.loadRunId = loadRunId
  if (searchParams.get('errors') === 'true') filter.errorsOnly = true
  const before = searchParams.get('before')
  if (before !== null && before !== '') {
    const parsed = parseNonNegativeNumber(before, 'before')
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    filter.before = parsed
  }
  return { ok: true, filter }
}
