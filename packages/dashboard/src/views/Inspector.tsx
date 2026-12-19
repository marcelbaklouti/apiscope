import { useEffect, useMemo, useRef, useState } from 'react'
import { api, isSpanQueryEmpty } from '../lib/api'
import { useHashRoute } from '../lib/router'
import { useDashboardStore } from '../lib/store'
import { MetricExplainer } from '../components/MetricExplainer'
import { curlCommand, fetchSnippet, reproducibleRequest } from '../lib/request-snippets'
import { editorLabels, editorUrl, parseStack, type EditorChoice } from '../lib/stack-frames'
import { DEFAULT_TARGET_BASE_URL, TARGET_BASE_URL_KEY, isAnyString, useStoredState } from '../lib/stored-state'
import type { Child, NPlusOneGroup, ReplayResult, Span, SpanDetail, SpanError, SpanQuery } from '../lib/types'

function payloadBytes(payload: Span['response']): number | null {
  if (payload === undefined) return null
  const declared = payload.headers['content-length'] ?? payload.headers['Content-Length']
  if (declared !== undefined) {
    const parsed = Number(declared)
    if (Number.isInteger(parsed) && parsed >= 0) return parsed
  }
  if (payload.body !== undefined) return payload.body.length
  return null
}

function humanizeBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kilobytes = bytes / 1024
  if (kilobytes < 1024) return `${Math.round(kilobytes)} KB`
  return `${(kilobytes / 1024).toFixed(1)} MB`
}

export function formatDuration(milliseconds: number): string {
  if (milliseconds < 1) return `${Math.round(milliseconds * 1000)}µs`
  return `${milliseconds.toFixed(1)}ms`
}

function waterfallRowLabel(child: Child): string {
  return child.kind === 'db' ? `${child.system} · ${child.statement}` : `${child.method} ${child.url}`
}

function waterfallRowBarColor(kind: 'root' | 'db' | 'fetch'): string {
  if (kind === 'root') return 'var(--text-dim)'
  if (kind === 'db') return 'var(--kind-db)'
  return 'var(--status-3xx)'
}

function Waterfall({ span, childSpans }: { span: Span; childSpans: Child[] }) {
  const total = Math.max(span.timing.duration, 1)
  const rows = [
    { label: `${span.method} ${span.actualPath}`, start: 0, duration: span.timing.duration, root: true, kind: 'root' as const, child: null as Child | null },
    ...childSpans.map((child) => ({
      label: waterfallRowLabel(child),
      start: Math.max(0, child.timing.start - span.timing.start),
      duration: child.timing.duration,
      root: false,
      kind: child.kind,
      child
    }))
  ]
  return (
    <div data-testid="waterfall">
      {rows.map((row, index) => (
        <div
          key={index}
          data-testid={row.kind === 'db' ? 'waterfall-row-db' : row.kind === 'fetch' ? 'waterfall-row-fetch' : 'waterfall-row-root'}
          className="waterfall-row"
          style={{
            display: 'grid',
            gridTemplateColumns: '260px 1fr 70px 60px',
            gap: 8,
            alignItems: 'center',
            paddingLeft: row.root ? 0 : 16,
            borderLeft: row.root ? 'none' : '1px solid var(--border-hairline)',
            marginLeft: row.root ? 0 : 4
          }}
        >
          <span
            className="mono"
            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: row.root ? 600 : 400 }}
          >
            {row.label}
          </span>
          <div style={{ position: 'relative', height: 10, background: 'var(--bg)' }}>
            <div
              style={{
                position: 'absolute',
                left: `${(row.start / total) * 100}%`,
                width: `${Math.max((row.duration / total) * 100, 0.5)}%`,
                top: 2,
                bottom: 2,
                background: waterfallRowBarColor(row.kind)
              }}
            />
          </div>
          <span className="num">{formatDuration(row.duration)}</span>
          <span className="num" style={{ color: 'var(--text-dim)' }}>
            {row.child?.kind === 'db' && row.child.rowCount !== null ? `${row.child.rowCount} ${row.child.rowCount === 1 ? 'row' : 'rows'}` : ''}
          </span>
        </div>
      ))}
    </div>
  )
}

function NPlusOneBanner({ groups }: { groups: NPlusOneGroup[] }) {
  if (groups.length === 0) return null
  return (
    <div className="banner" data-kind="warn" data-testid="n-plus-one-banner">
      {groups.map((group, index) => (
        <div key={index} className="mono">
          n+1: {group.count}× {group.system} · {group.template}
        </div>
      ))}
    </div>
  )
}

function PayloadCard({ title, payload }: { title: string; payload: Span['request'] }) {
  if (payload === undefined) return null
  const bytes = title === 'response' ? payloadBytes(payload) : null
  return (
    <section className="card">
      <h3>
        {title}
        {bytes !== null && (
          <span className="metric" style={{ color: 'var(--text-dim)', marginLeft: 8 }}>
            <MetricExplainer
              label="payload size"
              explanation="Bytes sent back to the client. Large text bodies without compression cost users download time; consider gzip or trimming fields."
            >
              {humanizeBytes(bytes)}
            </MetricExplainer>
          </span>
        )}
        {payload.redactedHeaders.length > 0 && (
          <span className="metric" style={{ color: 'var(--status-4xx)', marginLeft: 8 }}>
            {payload.redactedHeaders.length} redacted
          </span>
        )}
        {payload.truncated && (
          <span className="metric" style={{ color: 'var(--status-4xx)', marginLeft: 8 }}>
            truncated
          </span>
        )}
      </h3>
      <table>
        <tbody>
          {Object.entries(payload.headers).map(([name, value]) => (
            <tr key={name}>
              <td className="mono">{name}</td>
              <td className="mono">{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {payload.body !== undefined && <pre className="mono">{payload.body}</pre>}
    </section>
  )
}

const VISIBLE_ROW_LIMIT = 200
const FILTER_DEBOUNCE_MS = 250
const EDITOR_CHOICES = Object.keys(editorLabels) as EditorChoice[]

function isEditorChoice(value: string): value is EditorChoice {
  return (EDITOR_CHOICES as string[]).includes(value)
}

function normalizeStatusInput(value: string): string {
  const trimmed = value.trim().toLowerCase()
  return /^[1-5]$/.test(trimmed) ? `${trimmed}xx` : trimmed
}

function statusColor(statusCode: number): string | undefined {
  if (statusCode >= 500) return 'var(--status-5xx)'
  if (statusCode >= 400) return 'var(--status-4xx)'
  return undefined
}

function mergeChildren(fetched: Child[], live: Child[] | undefined): Child[] {
  if (live === undefined || live.length === 0) return fetched
  const knownIds = new Set(fetched.map((child) => child.id))
  const lateChildren = live.filter((child) => !knownIds.has(child.id))
  if (lateChildren.length === 0) return fetched
  return [...fetched, ...lateChildren].sort((first, second) => first.timing.start - second.timing.start)
}

function useCopyFeedback(): [string | null, (label: string, text: string) => void] {
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null)
  useEffect(() => {
    if (copiedLabel === null) return
    const timer = setTimeout(() => setCopiedLabel(null), 1500)
    return () => clearTimeout(timer)
  }, [copiedLabel])
  const copy = (label: string, text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => setCopiedLabel(label))
      .catch(() => setCopiedLabel(`${label} failed`))
  }
  return [copiedLabel, copy]
}

function ErrorDetails({ error }: { error: SpanError }) {
  const [editor, setEditor] = useStoredState<EditorChoice>('apiscope-editor', 'vscode', isEditorChoice)
  const stackLines = useMemo(() => (error.stack === undefined ? [] : parseStack(error.stack)), [error.stack])
  const heading = error.name !== undefined && error.name !== '' && !error.message.startsWith(error.name) ? `${error.name}: ${error.message}` : error.message
  return (
    <section className="card error-card" data-testid="span-error">
      <h3 className="mono" style={{ color: 'var(--status-5xx)' }}>
        {heading}
      </h3>
      {error.digest !== undefined && <p className="metric">digest {error.digest}</p>}
      {stackLines.length > 0 && (
        <>
          <div className="toolbar">
            <span className="metric">stack trace</span>
            <label className="inline-label">
              open in
              <select aria-label="editor for stack links" value={editor} onChange={(event) => setEditor(event.target.value as EditorChoice)}>
                {EDITOR_CHOICES.map((choice) => (
                  <option key={choice} value={choice}>
                    {editorLabels[choice]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <pre className="mono stack" data-testid="stack-trace">
            {stackLines.map((stackLine, index) => {
              const href = stackLine.location === null ? null : editorUrl(editor, stackLine.location)
              return (
                <div key={index} data-library={stackLine.isLibraryFrame}>
                  {href === null ? stackLine.text : <a href={href}>{stackLine.text}</a>}
                </div>
              )
            })}
          </pre>
        </>
      )}
    </section>
  )
}

function ReplayPanel({ span }: { span: Span }) {
  const [baseUrl, setBaseUrl] = useStoredState(TARGET_BASE_URL_KEY, DEFAULT_TARGET_BASE_URL, isAnyString)
  const [result, setResult] = useState<ReplayResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [replaying, setReplaying] = useState(false)
  const [copiedLabel, copy] = useCopyFeedback()
  const request = useMemo(() => reproducibleRequest(span, baseUrl), [span, baseUrl])

  useEffect(() => {
    setResult(null)
    setError(null)
  }, [span.id])

  const replay = async () => {
    setError(null)
    setReplaying(true)
    try {
      setResult(await api.replaySpan(span.id, baseUrl))
    } catch (replayError) {
      setResult(null)
      setError(replayError instanceof Error ? replayError.message : String(replayError))
    } finally {
      setReplaying(false)
    }
  }

  const durationDelta = result === null ? null : result.durationMs - span.timing.duration
  return (
    <section className="card" data-testid="replay-panel">
      <div className="toolbar">
        <label className="inline-label grow">
          app url
          <input aria-label="app base url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
        </label>
        <button className="primary" onClick={() => void replay()} disabled={replaying} data-testid="replay-button">
          {replaying ? 'sending' : 'replay'}
        </button>
        <button onClick={() => copy('curl', curlCommand(request))} data-testid="copy-curl">
          copy as cURL
        </button>
        <button onClick={() => copy('fetch', fetchSnippet(request))} data-testid="copy-fetch">
          copy as fetch
        </button>
        {copiedLabel !== null && (
          <span className="metric" role="status">
            {copiedLabel.endsWith('failed') ? copiedLabel : `${copiedLabel} copied`}
          </span>
        )}
      </div>
      {(request.omittedHeaders.length > 0 || request.bodyTruncated) && (
        <p className="metric" style={{ color: 'var(--status-4xx)' }}>
          {request.omittedHeaders.length > 0 && `left out redacted headers: ${request.omittedHeaders.join(', ')}. `}
          {request.bodyTruncated && 'the captured request body was truncated, the replay sends what was captured.'}
        </p>
      )}
      {error !== null && (
        <div className="banner" data-kind="error" role="alert">
          {error}
        </div>
      )}
      {result !== null && durationDelta !== null && (
        <div data-testid="replay-result">
          <p className="metric">
            replay →{' '}
            <span style={{ color: statusColor(result.statusCode) }}>{result.statusCode}</span>
            {result.statusCode !== span.statusCode && (
              <span style={{ color: 'var(--status-4xx)' }}> (was {span.statusCode})</span>
            )}{' '}
            · {result.durationMs.toFixed(1)}ms ({durationDelta >= 0 ? '+' : ''}
            {durationDelta.toFixed(1)}ms vs captured)
          </p>
          {result.body !== '' && (
            <pre className="mono">
              {result.body}
              {result.bodyTruncated && '\n… truncated'}
            </pre>
          )}
        </div>
      )}
    </section>
  )
}

interface FilterControlsProps {
  query: SpanQuery
  onChange: (patch: Partial<SpanQuery>) => void
  methods: string[]
  routePatterns: string[]
}

function FilterControls({ query, onChange, methods, routePatterns }: FilterControlsProps) {
  return (
    <div className="toolbar" data-testid="span-filters">
      <select aria-label="method filter" value={query.method ?? ''} onChange={(event) => onChange({ method: event.target.value })}>
        <option value="">all methods</option>
        {methods.map((method) => (
          <option key={method}>{method}</option>
        ))}
      </select>
      <select aria-label="route filter" value={query.route ?? ''} onChange={(event) => onChange({ route: event.target.value })}>
        <option value="">all routes</option>
        {routePatterns.map((pattern) => (
          <option key={pattern}>{pattern}</option>
        ))}
      </select>
      <input
        aria-label="status filter"
        placeholder="status: 5xx, 404"
        size={14}
        value={query.status ?? ''}
        onChange={(event) => onChange({ status: event.target.value })}
      />
      <input
        aria-label="path search"
        placeholder="path contains"
        size={14}
        value={query.q ?? ''}
        onChange={(event) => onChange({ q: event.target.value })}
      />
      <input
        aria-label="minimum duration"
        placeholder="min ms"
        inputMode="numeric"
        size={6}
        value={query.minDurationMs ?? ''}
        onChange={(event) => onChange({ minDurationMs: event.target.value })}
      />
      <label className="inline-label">
        <input type="checkbox" checked={query.errors === true} onChange={(event) => onChange({ errors: event.target.checked })} />
        errors only
      </label>
    </div>
  )
}

function useServerSpans(query: SpanQuery, enabled: boolean, refreshToken: number): { spans: Span[] | null; error: string | null } {
  const [spans, setSpans] = useState<Span[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const serializedQuery = JSON.stringify(query)
  useEffect(() => {
    if (!enabled) {
      setSpans(null)
      setError(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void api
        .searchSpans(JSON.parse(serializedQuery) as SpanQuery)
        .then((result) => {
          if (cancelled) return
          setSpans(result)
          setError(null)
        })
        .catch((searchError: unknown) => {
          if (cancelled) return
          setSpans([])
          setError(searchError instanceof Error ? searchError.message : String(searchError))
        })
    }, FILTER_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [serializedQuery, enabled, refreshToken])
  return { spans, error }
}

export function Inspector({ spanId, loadRunId = null }: { spanId: string | null; loadRunId?: string | null }) {
  const liveSpans = useDashboardStore((state) => state.spans)
  const routes = useDashboardStore((state) => state.routes)
  const paused = useDashboardStore((state) => state.paused)
  const pausedCount = useDashboardStore((state) => state.pausedBacklog.spans.length)
  const setPaused = useDashboardStore((state) => state.setPaused)
  const lateChildren = useDashboardStore((state) => (spanId === null ? undefined : state.childSpansByParent[spanId]))
  const { navigate } = useHashRoute()
  const [detail, setDetail] = useState<SpanDetail | null>(null)
  const [filters, setFilters] = useState<SpanQuery>({})
  const [targetBaseUrl] = useStoredState(TARGET_BASE_URL_KEY, DEFAULT_TARGET_BASE_URL, isAnyString)
  const [clearError, setClearError] = useState<string | null>(null)
  const [refreshToken, setRefreshToken] = useState(0)

  const serverQuery = useMemo<SpanQuery>(
    () => ({
      ...filters,
      status: normalizeStatusInput(filters.status ?? ''),
      ...(loadRunId === null ? {} : { loadRunId })
    }),
    [filters, loadRunId]
  )
  const useServer = loadRunId !== null || !isSpanQueryEmpty(serverQuery)
  const server = useServerSpans(serverQuery, useServer, refreshToken)
  const spans = useServer ? (server.spans ?? []) : liveSpans

  useEffect(() => {
    if (spanId === null) {
      setDetail(null)
      return
    }
    let cancelled = false
    void api
      .spanById(spanId)
      .then((result) => {
        if (!cancelled) setDetail(result)
      })
      .catch(() => {
        if (!cancelled) setDetail(null)
      })
    return () => {
      cancelled = true
    }
  }, [spanId])

  const methods = useMemo(
    () => [...new Set([...liveSpans.map((span) => span.method), ...routes.map((route) => route.method)])].sort(),
    [liveSpans, routes]
  )
  const routePatterns = useMemo(() => [...new Set(routes.map((route) => route.pattern))].sort(), [routes])
  const visibleSpans = spans.slice(0, VISIBLE_ROW_LIMIT)

  const inspectorPathFor = (nextSpanId: string): string =>
    loadRunId === null ? `/inspector/${nextSpanId}` : `/inspector/run/${loadRunId}/${nextSpanId}`

  const selectedSpanIdRef = useRef(spanId)
  useEffect(() => {
    selectedSpanIdRef.current = spanId
  }, [spanId])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key !== 'j' && event.key !== 'k') return
      const currentSpanId = selectedSpanIdRef.current
      const currentIndex = visibleSpans.findIndex((span) => span.id === currentSpanId)
      const nextIndex =
        event.key === 'j' ? Math.min(currentIndex + 1, visibleSpans.length - 1) : Math.max(currentIndex - 1, 0)
      const next = visibleSpans[nextIndex]
      if (next === undefined || next.id === currentSpanId) return
      selectedSpanIdRef.current = next.id
      navigate(inspectorPathFor(next.id))
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [visibleSpans, navigate, loadRunId])

  const clearAll = async () => {
    if (!window.confirm('Delete every captured request from the collector? Load runs and routes are kept.')) return
    setClearError(null)
    try {
      await api.clearSpans()
      setDetail(null)
      setRefreshToken((token) => token + 1)
      if (spanId !== null) navigate(loadRunId === null ? '/inspector' : `/inspector/run/${loadRunId}`)
    } catch (error) {
      setClearError(error instanceof Error ? error.message : String(error))
    }
  }

  const updateFilters = (patch: Partial<SpanQuery>) => setFilters((current) => ({ ...current, ...patch }))
  const filtersActive = !isSpanQueryEmpty({ ...filters, status: normalizeStatusInput(filters.status ?? '') })
  const detailChildren = detail === null ? [] : mergeChildren(detail.childSpans, lateChildren)
  const listLoading = useServer && server.spans === null

  return (
    <div className="grid-2 inspector">
      <section>
        {loadRunId !== null && (
          <p className="metric" data-testid="load-run-filter">
            filtered to load run {loadRunId}
          </p>
        )}
        <FilterControls query={filters} onChange={updateFilters} methods={methods} routePatterns={routePatterns} />
        <div className="toolbar">
          {loadRunId === null && (
            <button onClick={() => setPaused(!paused)} data-testid="pause-toggle" aria-pressed={paused}>
              {paused ? `resume${pausedCount > 0 ? ` (${pausedCount} new)` : ''}` : 'pause'}
            </button>
          )}
          <a className="button-link" href={api.harUrl(serverQuery, targetBaseUrl)} download data-testid="export-har">
            export HAR
          </a>
          <button onClick={() => void clearAll()} data-testid="clear-spans">
            clear
          </button>
          {filtersActive && (
            <button onClick={() => setFilters({})} data-testid="reset-filters">
              reset filters
            </button>
          )}
          <span className="metric" style={{ marginLeft: 'auto' }}>
            {listLoading
              ? 'searching'
              : spans.length > VISIBLE_ROW_LIMIT
                ? `showing ${VISIBLE_ROW_LIMIT} of ${spans.length}`
                : `${spans.length} requests`}
            {useServer ? ' · from storage' : paused ? ' · paused' : ' · live'}
          </span>
        </div>
        {server.error !== null && (
          <div className="banner" data-kind="error" role="alert">
            {server.error}
          </div>
        )}
        {clearError !== null && (
          <div className="banner" data-kind="error" role="alert">
            {clearError}
          </div>
        )}
        {listLoading ? (
          <div className="empty">loading requests</div>
        ) : spans.length === 0 ? (
          <div className="empty">
            {loadRunId !== null
              ? 'no spans found for this run'
              : filtersActive
                ? 'no request matches these filters'
                : 'no requests captured yet — send a request to your app'}
          </div>
        ) : (
          <div className="table-scroll" data-testid="table-scroll">
            <table data-testid="span-list">
              <thead>
                <tr>
                  <th>method</th>
                  <th>path</th>
                  <th className="num">status</th>
                  <th className="num">duration</th>
                </tr>
              </thead>
              <tbody>
                {visibleSpans.map((span) => (
                  <tr
                    key={span.id}
                    data-selected={span.id === spanId}
                    onClick={() => navigate(inspectorPathFor(span.id))}
                    style={{ cursor: 'pointer' }}
                  >
                    <td className="mono">{span.method}</td>
                    <td className="mono">{span.actualPath}</td>
                    <td className="num" style={{ color: statusColor(span.statusCode) }}>
                      {span.statusCode}
                    </td>
                    <td className="num">{formatDuration(span.timing.duration)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section>
        {detail === null ? (
          <div className="empty">select a request (j/k to move)</div>
        ) : (
          <div className="inspector-detail">
            <h2 className="mono" data-testid="span-detail-title">
              {detail.span.method} {detail.span.actualPath} → {detail.span.statusCode}
            </h2>
            <p className="metric">
              pattern {detail.span.routePattern ?? 'unmatched'} · {detail.span.framework}/{detail.span.runtime} ·{' '}
              {formatDuration(detail.span.timing.duration)} · {new Date(detail.span.timing.start).toLocaleTimeString()}
            </p>
            {detail.span.error !== undefined && <ErrorDetails error={detail.span.error} />}
            <NPlusOneBanner groups={detail.nPlusOne} />
            <Waterfall span={detail.span} childSpans={detailChildren} />
            <ReplayPanel span={detail.span} />
            <PayloadCard title="request" payload={detail.span.request} />
            <PayloadCard title="response" payload={detail.span.response} />
          </div>
        )}
      </section>
    </div>
  )
}
