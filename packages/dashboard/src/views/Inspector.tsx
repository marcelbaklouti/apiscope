import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, isSpanQueryEmpty } from '../lib/api'
import { useHashRoute } from '../lib/router'
import { useDashboardStore } from '../lib/store'
import { RequestPrint } from '../components/RequestPrint'
import { MetricExplainer } from '../components/MetricExplainer'
import { bashCurlCommand, fetchSnippet, powerShellCurlCommand, reproducibleRequest, type SnippetResult } from '../lib/request-snippets'
import { editorLabels, editorUrl, parseStack, type EditorChoice } from '../lib/stack-frames'
import { DEFAULT_TARGET_BASE_URL, TARGET_BASE_URL_KEY, isAnyString, useStoredState } from '../lib/stored-state'
import { EDITOR_CHOICES, usePreferences } from '../lib/preferences'
import { Duration, StatusCode, useSlowRequestMs } from '../components/Signal'
import { formatMilliseconds, humanizeBytes, type Signal } from '../lib/format'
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

function waterfallRowLabel(child: Child): ReactNode {
  if (child.kind === 'db') {
    return (
      <>
        <span className="kind" data-kind="db">
          {child.system}
        </span>{' '}
        {child.statement}
      </>
    )
  }
  return (
    <>
      <span className="kind" data-kind="http">
        {child.method}
      </span>{' '}
      {child.url}
    </>
  )
}

function Waterfall({ span, childSpans }: { span: Span; childSpans: Child[] }) {
  const total = Math.max(span.timing.duration, 1)
  const rows = [
    {
      label: (
        <>
          {span.method} {span.actualPath}
        </>
      ) as ReactNode,
      start: 0,
      duration: span.timing.duration,
      kind: 'root' as 'root' | 'db' | 'fetch',
      child: null as Child | null
    },
    ...childSpans.map((child) => ({
      label: waterfallRowLabel(child),
      start: Math.max(0, child.timing.start - span.timing.start),
      duration: child.timing.duration,
      kind: child.kind as 'root' | 'db' | 'fetch',
      child
    }))
  ]
  return (
    <section aria-labelledby="timeline-heading">
      <h3 id="timeline-heading" className="section-title">
        Where the time went
      </h3>
      {childSpans.length > 0 && (
        <p className="print-guide">
          <span className="kind" data-kind="db">
            database calls above the line
          </span>
          <span className="kind" data-kind="http">
            HTTP calls below it
          </span>
        </p>
      )}
      <RequestPrint span={span} childSpans={childSpans} scale="full" />
      <div className="waterfall" data-testid="waterfall">
        {rows.map((row, index) => (
          <div
            key={index}
            data-testid={row.kind === 'db' ? 'waterfall-row-db' : row.kind === 'fetch' ? 'waterfall-row-fetch' : 'waterfall-row-root'}
            className="waterfall-row"
            data-kind={row.kind}
          >
            <span className="waterfall-label" title={row.child === null ? `${span.method} ${span.actualPath}` : row.child.kind === 'db' ? row.child.statement : `${row.child.method} ${row.child.url}`}>
              {row.label}
            </span>
            <span className="waterfall-track">
              <span
                className="waterfall-bar"
                style={{
                  left: `${(row.start / total) * 100}%`,
                  width: `${Math.max((row.duration / total) * 100, 0.6)}%`
                }}
              />
            </span>
            <span className="figure">{formatMilliseconds(row.duration)}</span>
            <span className="figure waterfall-rows">
              {row.child?.kind === 'db' && row.child.rowCount !== null ? `${row.child.rowCount} ${row.child.rowCount === 1 ? 'row' : 'rows'}` : ''}
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}

function NPlusOneBanner({ groups }: { groups: NPlusOneGroup[] }) {
  if (groups.length === 0) return null
  return (
    <div className="callout" data-tone="warn" data-testid="n-plus-one-banner">
      <h3 className="callout-title">The same query ran in a loop</h3>
      {groups.map((group, index) => (
        <p key={index}>
          <span className="figure">n+1: {group.count}×</span> on {group.system}: <code className="inline-code">{group.template}</code>
        </p>
      ))}
      <p>Load the rows in one query, with a join or an IN list, instead of one query per item.</p>
    </div>
  )
}

function PayloadCard({ title, payload }: { title: string; payload: Span['request'] }) {
  if (payload === undefined) return null
  const bytes = title === 'response' ? payloadBytes(payload) : null
  return (
    <section aria-label={title}>
      <h3 className="section-title section-title-row">
        <span>{title === 'request' ? 'Request headers' : 'Response headers'}</span>
        {bytes !== null && (
          <span className="section-note">
            <MetricExplainer
              label="payload size"
              explanation="Bytes sent back to the client. Large text bodies without compression cost users download time; consider gzip or trimming fields."
            >
              {humanizeBytes(bytes)}
            </MetricExplainer>
          </span>
        )}
        {payload.redactedHeaders.length > 0 && (
          <span className="section-note">
            {payload.redactedHeaders.length} redacted
          </span>
        )}
        {payload.truncated && (
          <span className="section-note">
            body cut at the capture limit
          </span>
        )}
      </h3>
      <table className="header-table">
        <tbody>
          {Object.entries(payload.headers).map(([name, value]) => (
            <tr key={name}>
              <th scope="row">{name}</th>
              <td>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {payload.body !== undefined && <pre className="glass code">{payload.body}</pre>}
    </section>
  )
}

const VISIBLE_ROW_LIMIT = 200
const FILTER_DEBOUNCE_MS = 250
function normalizeStatusInput(value: string): string {
  const trimmed = value.trim().toLowerCase()
  return /^[1-5]$/.test(trimmed) ? `${trimmed}xx` : trimmed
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
  const editor = usePreferences((state) => state.editor)
  const setEditor = usePreferences((state) => state.setEditor)
  const stackLines = useMemo(() => (error.stack === undefined ? [] : parseStack(error.stack)), [error.stack])
  const heading = error.name !== undefined && error.name !== '' && !error.message.startsWith(error.name) ? `${error.name}: ${error.message}` : error.message
  return (
    <section className="error-details" data-testid="span-error">
      <div className="callout" data-tone="error">
        <h3 className="callout-title">{heading}</h3>
        {error.digest !== undefined && <p>digest {error.digest}</p>}
      </div>
      {stackLines.length > 0 && (
        <>
          <div className="toolbar">
            <span className="section-note">Your code is highlighted, library code is dimmed.</span>
            <label className="inline-label">
              Open in
              <select aria-label="editor for stack links" value={editor} onChange={(event) => setEditor(event.target.value as EditorChoice)}>
                {EDITOR_CHOICES.map((choice) => (
                  <option key={choice} value={choice}>
                    {editorLabels[choice]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <pre className="glass code stack" data-testid="stack-trace">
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

interface CopySnippetButtonProps {
  label: string
  snippet: SnippetResult
  onCopy: (text: string) => void
  testId: string
}

function CopySnippetButton({ label, snippet, onCopy, testId }: CopySnippetButtonProps) {
  return (
    <button
      type="button"
      className="key"
      disabled={'refusal' in snippet}
      onClick={() => {
        if ('text' in snippet) onCopy(snippet.text)
      }}
      data-testid={testId}
    >
      {label}
    </button>
  )
}

function ReplayPanel({ span }: { span: Span }) {
  const [baseUrl, setBaseUrl] = useStoredState(TARGET_BASE_URL_KEY, DEFAULT_TARGET_BASE_URL, isAnyString)
  const [result, setResult] = useState<ReplayResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [replaying, setReplaying] = useState(false)
  const [copiedLabel, copy] = useCopyFeedback()
  const { result: reproduction, omittedHeaders, unsafeHeaders, bodyTruncated } = useMemo(() => reproducibleRequest(span, baseUrl), [span, baseUrl])
  const snippets = useMemo(
    () =>
      'refusal' in reproduction
        ? { bash: reproduction, powerShell: reproduction, fetch: reproduction }
        : {
            bash: bashCurlCommand(reproduction.request),
            powerShell: powerShellCurlCommand(reproduction.request),
            fetch: fetchSnippet(reproduction.request)
          },
    [reproduction]
  )
  const curlRefusals =
    'refusal' in reproduction
      ? []
      : [
          { shell: 'bash and zsh', snippet: snippets.bash },
          { shell: 'PowerShell', snippet: snippets.powerShell }
        ].flatMap(({ shell, snippet }) => ('refusal' in snippet ? [`Can’t copy as cURL for ${shell}. ${snippet.refusal}`] : []))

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
    <section data-testid="replay-panel" aria-labelledby="replay-heading">
      <h3 id="replay-heading" className="section-title">
        Send it again
      </h3>
      <div className="toolbar">
        <label className="inline-label grow">
          App URL
          <input aria-label="app base url" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} />
        </label>
        <button type="button" className="key primary" onClick={() => void replay()} disabled={replaying} data-testid="replay-button">
          {replaying ? 'Sending' : 'Replay'}
        </button>
        <CopySnippetButton label="Copy as cURL for bash or zsh" snippet={snippets.bash} onCopy={(text) => copy('cURL for bash or zsh', text)} testId="copy-curl" />
        <CopySnippetButton
          label="Copy as cURL for PowerShell"
          snippet={snippets.powerShell}
          onCopy={(text) => copy('cURL for PowerShell', text)}
          testId="copy-curl-powershell"
        />
        <CopySnippetButton label="Copy as fetch" snippet={snippets.fetch} onCopy={(text) => copy('fetch', text)} testId="copy-fetch" />
        {copiedLabel !== null && (
          <span className="section-note" role="status">
            {copiedLabel.endsWith('failed') ? copiedLabel : `${copiedLabel} copied`}
          </span>
        )}
      </div>
      {'refusal' in reproduction && (
        <p className="note" data-tone="warn" role="status" data-testid="copy-refusal">
          {reproduction.refusal}
        </p>
      )}
      {curlRefusals.map((refusal) => (
        <p key={refusal} className="note" data-tone="warn" role="status" data-testid="copy-refusal">
          {refusal}
        </p>
      ))}
      {(omittedHeaders.length > 0 || unsafeHeaders.length > 0 || bodyTruncated) && (
        <p className="note">
          {omittedHeaders.length > 0 && `left out redacted headers: ${omittedHeaders.join(', ')}. `}
          {unsafeHeaders.length > 0 && `left out ${unsafeHeaders.length} malformed ${unsafeHeaders.length === 1 ? 'header' : 'headers'} from copies. `}
          {bodyTruncated && 'the captured request body was truncated, the replay sends what was captured.'}
        </p>
      )}
      {error !== null && (
        <div className="banner" data-kind="error" role="alert">
          {error}
        </div>
      )}
      {result !== null && durationDelta !== null && (
        <div data-testid="replay-result">
          <p className="replay-summary">
            Answered{' '}
            <StatusCode code={result.statusCode} />
            {result.statusCode !== span.statusCode && <> (was {span.statusCode})</>} in{' '}
            <span className="figure">{formatMilliseconds(result.durationMs)}</span>,{' '}
            <span className="figure">{formatMilliseconds(Math.abs(durationDelta))}</span> {durationDelta >= 0 ? 'slower' : 'faster'} than the captured request.
          </p>
          {result.body !== '' && (
            <pre className="glass code">
              {result.body}
              {result.bodyTruncated && '\n… truncated'}
            </pre>
          )}
        </div>
      )}
    </section>
  )
}

function StateFilter({ query, onChange }: { query: SpanQuery; onChange: (patch: Partial<SpanQuery>) => void }): ReactNode {
  const slowRequestMs = String(useSlowRequestMs())
  const status = normalizeStatusInput(query.status ?? '')
  const minDurationMs = query.minDurationMs ?? ''
  const everyState = { errors: false, status: '', minDurationMs: '' }
  const options: Array<{ label: string; signal?: Signal; patch: Partial<SpanQuery>; active: boolean }> = [
    { label: 'All', patch: everyState, active: query.errors !== true && status === '' && minDurationMs === '' },
    { label: 'Server errors', signal: 'server', patch: { ...everyState, errors: true }, active: query.errors === true },
    { label: 'Client errors', signal: 'client', patch: { ...everyState, status: '4xx' }, active: status === '4xx' },
    { label: 'Slow', signal: 'slow', patch: { ...everyState, minDurationMs: slowRequestMs }, active: minDurationMs === slowRequestMs }
  ]
  return (
    <div className="segmented state-filter" role="group" aria-label="state filter">
      {options.map((option) => (
        <button key={option.label} type="button" data-signal={option.signal} aria-pressed={option.active} onClick={() => onChange(option.patch)}>
          {option.label}
        </button>
      ))}
    </div>
  )
}

interface FilterControlsProps {
  query: SpanQuery
  onChange: (patch: Partial<SpanQuery>) => void
  methods: string[]
  routePatterns: string[]
  appNames: string[]
}

function FilterControls({ query, onChange, methods, routePatterns, appNames }: FilterControlsProps) {
  return (
    <div className="toolbar" data-testid="span-filters">
      <StateFilter query={query} onChange={onChange} />
      <select aria-label="method filter" value={query.method ?? ''} onChange={(event) => onChange({ method: event.target.value })}>
        <option value="">All methods</option>
        {methods.map((method) => (
          <option key={method}>{method}</option>
        ))}
      </select>
      <select aria-label="route filter" value={query.route ?? ''} onChange={(event) => onChange({ route: event.target.value })}>
        <option value="">All routes</option>
        {routePatterns.map((pattern) => (
          <option key={pattern}>{pattern}</option>
        ))}
      </select>
      {(appNames.length > 1 || (query.app ?? '') !== '') && (
        <select aria-label="app filter" value={query.app ?? ''} onChange={(event) => onChange({ app: event.target.value })}>
          <option value="">All apps</option>
          {appNames.map((appName) => (
            <option key={appName}>{appName}</option>
          ))}
        </select>
      )}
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
  const filterPrefill = useDashboardStore((state) => state.requestFilterPrefill)
  const setFilterPrefill = useDashboardStore((state) => state.setRequestFilterPrefill)
  const [filters, setFilters] = useState<SpanQuery>(filterPrefill ?? {})
  useEffect(() => {
    if (filterPrefill === null) return
    setFilters(filterPrefill)
    setFilterPrefill(null)
  }, [filterPrefill, setFilterPrefill])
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
  const appNames = useMemo(() => [...new Set(routes.map((route) => route.appName))].sort(), [routes])
  const visibleSpans = spans.slice(0, VISIBLE_ROW_LIMIT)

  const inspectorPathFor = (nextSpanId: string): string =>
    loadRunId === null ? `/requests/${nextSpanId}` : `/requests/run/${loadRunId}/${nextSpanId}`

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
      if (spanId !== null) navigate(loadRunId === null ? '/requests' : `/requests/run/${loadRunId}`)
    } catch (error) {
      setClearError(error instanceof Error ? error.message : String(error))
    }
  }

  const updateFilters = (patch: Partial<SpanQuery>) => setFilters((current) => ({ ...current, ...patch }))
  const filtersActive = !isSpanQueryEmpty({ ...filters, status: normalizeStatusInput(filters.status ?? '') })
  const detailChildren = detail === null ? [] : mergeChildren(detail.childSpans, lateChildren)
  const listLoading = useServer && server.spans === null

  const countLabel = listLoading
    ? 'Searching'
    : spans.length > VISIBLE_ROW_LIMIT
      ? `Showing ${VISIBLE_ROW_LIMIT} of ${spans.length}`
      : `${spans.length} ${spans.length === 1 ? 'request' : 'requests'}`
  const sourceLabel = useServer ? 'from storage' : paused ? 'paused' : 'live'

  return (
    <div className="requests" data-has-detail={detail !== null}>
      <section className="requests-list" aria-label="requests">
        {loadRunId !== null && (
          <p className="note" data-testid="load-run-filter">
            Showing requests sent by load run <span className="path">{loadRunId}</span>.{' '}
            <a className="text-link" href={`#/load/${loadRunId}`}>
              Back to the run
            </a>
          </p>
        )}
        <FilterControls query={filters} onChange={updateFilters} methods={methods} routePatterns={routePatterns} appNames={appNames} />
        <div className="toolbar">
          <span className="list-count">
            {countLabel}, <span data-source={sourceLabel}>{sourceLabel}</span>
          </span>
          {filtersActive && (
            <button type="button" className="text-button" onClick={() => setFilters({})} data-testid="reset-filters">
              Reset filters
            </button>
          )}
          <span className="toolbar-spacer" />
          {loadRunId === null && (
            <button type="button" className="key" onClick={() => setPaused(!paused)} data-testid="pause-toggle" aria-pressed={paused}>
              {paused ? `Resume${pausedCount > 0 ? ` (${pausedCount} new)` : ''}` : 'Pause'}
            </button>
          )}
          <a className="key" href={api.harUrl(serverQuery, targetBaseUrl)} download data-testid="export-har">
            Export HAR
          </a>
          <button type="button" className="key" data-tone="danger" onClick={() => void clearAll()} data-testid="clear-spans">
            Delete all
          </button>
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
          <p className="ledger-note">Loading requests.</p>
        ) : spans.length === 0 ? (
          <div className="state-message state-message-small">
            <h2>{loadRunId !== null ? 'No requests stored for this run' : filtersActive ? 'Nothing matches these filters' : 'No requests yet'}</h2>
            <p>{filtersActive ? 'Loosen a filter or reset them all.' : 'Send a request to your app. It shows up here within a second.'}</p>
          </div>
        ) : (
          <div className="table-scroll" data-testid="table-scroll">
            <table className="ledger-table request-table" data-testid="span-list">
              <thead>
                <tr>
                  <th>Request</th>
                  <th className="num">Status</th>
                  <th className="num">Duration</th>
                </tr>
              </thead>
              <tbody>
                {visibleSpans.map((span) => (
                  <tr
                    key={span.id}
                    className="clickable-row"
                    data-selected={span.id === spanId}
                    aria-selected={span.id === spanId}
                    onClick={() => navigate(inspectorPathFor(span.id))}
                  >
                    <td>
                      <a className="route-cell" href={`#${inspectorPathFor(span.id)}`} onClick={(event) => event.stopPropagation()}>
                        <span className="method">{span.method}</span>
                        <span className="path">{span.actualPath}</span>
                      </a>
                    </td>
                    <td className="num">
                      <StatusCode code={span.statusCode} />
                    </td>
                    <td className="num">
                      <Duration milliseconds={span.timing.duration} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="requests-detail" aria-label="request detail">
        {detail === null ? (
          <div className="state-message state-message-small">
            <h2>Pick a request</h2>
            <p>
              Click a row, or a mark on the scope. Use <kbd>j</kbd> and <kbd>k</kbd> to step through the list.
            </p>
          </div>
        ) : (
          <div className="inspector-detail">
            <header className="detail-head">
              <h2 className="detail-title" data-testid="span-detail-title">
                <span className="method">{detail.span.method}</span> <span className="path">{detail.span.actualPath}</span>
              </h2>
              <p className="detail-lede">
                Answered <StatusCode code={detail.span.statusCode} /> after <Duration milliseconds={detail.span.timing.duration} /> at{' '}
                <span className="figure">{new Date(detail.span.timing.start).toLocaleTimeString()}</span>.{' '}
                {detail.span.routePattern === null ? 'No route matched.' : (
                  <>
                    Matched <span className="path">{detail.span.routePattern}</span>
                  </>
                )}{' '}
                on {detail.span.framework}, {detail.span.runtime}.
              </p>
            </header>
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
