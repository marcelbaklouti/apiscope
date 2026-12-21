import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { routeDetailPath, useHashRoute } from '../lib/router'
import { useDashboardStore } from '../lib/store'
import { formatMilliseconds, statusClass } from '../lib/format'
import { Duration, SignalText, StatusCode, useSlowRequestMs } from '../components/Signal'
import { LaneSample } from '../components/LaneSample'
import { MetricExplainer } from '../components/MetricExplainer'
import type { RouteEntry, RouteStatsEntry, Span } from '../lib/types'

const EXPLAIN = {
  errors: 'Requests that returned a 5xx status. These are server-side failures, not client mistakes.',
  p50: 'Also called p50. The typical request. Half are faster than this, half slower.',
  p95: 'Also called p95. 1 in 20 requests is slower than this. Closer to what your worst-served users feel.',
  p99: 'Also called p99. 1 in 100 requests is slower than this. The rare tail, often a cold cache or a missing index.',
  nPlusOne: 'Requests on this route that ran the same database query many times in a loop.'
}

function useRouteStats(): RouteStatsEntry[] {
  const [stats, setStats] = useState<RouteStatsEntry[]>([])
  const spanCount = useDashboardStore((state) => state.spans.length)
  const refreshRoutes = useDashboardStore((state) => state.refreshRoutes)
  useEffect(() => {
    void api.routeStats().then(setStats).catch(() => setStats([]))
    void api.routes().then(refreshRoutes).catch(() => {})
  }, [spanCount, refreshRoutes])
  return stats
}

function statsFor(stats: RouteStatsEntry[], appName: string | null, method: string, pattern: string): RouteStatsEntry | undefined {
  return stats.find((entry) => entry.appName === appName && entry.method === method && entry.routePattern === pattern)
}

function sortByAttention(routes: RouteEntry[], stats: RouteStatsEntry[]): RouteEntry[] {
  const attention = (route: RouteEntry): [number, number] => {
    const routeStats = statsFor(stats, route.appName, route.method, route.pattern)
    return routeStats === undefined ? [0, -1] : [routeStats.errorCount / Math.max(routeStats.count, 1), routeStats.p95]
  }
  return routes
    .map((route) => ({ route, attention: attention(route) }))
    .sort((first, second) => second.attention[0] - first.attention[0] || second.attention[1] - first.attention[1])
    .map((entry) => entry.route)
}

function RoutesHeadline({ routes, stats }: { routes: RouteEntry[]; stats: RouteStatsEntry[] }): ReactNode {
  const slowRequestMs = useSlowRequestMs()
  const failing = stats.filter((entry) => entry.errorCount > 0).length
  const slow = stats.filter((entry) => entry.p95 >= slowRequestMs).length
  return (
    <header>
      <h1 className="area-title">
        {routes.length} {routes.length === 1 ? 'route' : 'routes'}
      </h1>
      <p className="area-lede">
        {failing === 0 && slow === 0 ? (
          'None of them returns server errors or takes long.'
        ) : (
          <>
            {failing > 0 && (
              <>
                <SignalText signal="server">{failing}</SignalText> with server errors
              </>
            )}
            {failing > 0 && slow > 0 && ', '}
            {slow > 0 && (
              <>
                <SignalText signal="slow">{slow}</SignalText> slow
              </>
            )}
            . They are listed first.
          </>
        )}
      </p>
    </header>
  )
}

function RouteTable({ routes, stats }: { routes: RouteEntry[]; stats: RouteStatsEntry[] }): ReactNode {
  const spans = useDashboardStore((state) => state.spans)
  const { navigate } = useHashRoute()
  const showApp = new Set(routes.map((route) => route.appName)).size > 1
  const isSharedByApps = (method: string, pattern: string) => routes.filter((route) => route.method === method && route.pattern === pattern).length > 1
  const samplesFor = (method: string, pattern: string) =>
    spans.filter((span) => span.method === method && span.routePattern === pattern)
  return (
    <div className="table-scroll" data-testid="table-scroll">
      <table className="ledger-table">
        <thead>
          <tr>
            <th>Route</th>
            {showApp && <th>App</th>}
            <th className="num request-count">Requests</th>
            <th className="num">
              <MetricExplainer label="server errors" explanation={EXPLAIN.errors}>
                Failed
              </MetricExplainer>
            </th>
            <th className="num">
              <MetricExplainer label="p50" explanation={EXPLAIN.p50}>
                Typical
              </MetricExplainer>
            </th>
            <th className="num">
              <MetricExplainer label="p95" explanation={EXPLAIN.p95}>
                Slowest 5%
              </MetricExplainer>
            </th>
            <th className="num">
              <MetricExplainer label="p99" explanation={EXPLAIN.p99}>
                Slowest 1%
              </MetricExplainer>
            </th>
            <th>Last 40 requests</th>
            <th className="num">
              <MetricExplainer label="n+1" explanation={EXPLAIN.nPlusOne}>
                Repeated queries
              </MetricExplainer>
            </th>
          </tr>
        </thead>
        <tbody>
          {routes.map((route) => {
            const routeStats = statsFor(stats, route.appName, route.method, route.pattern)
            const errorCount = routeStats?.errorCount ?? 0
            const detailPath = routeDetailPath(route.method, route.pattern, route.appName)
            return (
              <tr key={`${route.appName}-${route.method}-${route.pattern}`} className="clickable-row" onClick={() => navigate(detailPath)}>
                <td>
                  <a className="route-cell" href={`#${detailPath}`} onClick={(event) => event.stopPropagation()}>
                    <span className="method">{route.method}</span>
                    <span className="path">{route.pattern}</span>
                  </a>
                  {route.sourceFile !== undefined && <span className="route-source">{route.sourceFile}</span>}
                </td>
                {showApp && <td>{route.appName}</td>}
                <td className="num request-count">{routeStats?.count ?? 0}</td>
                <td className="num">{errorCount > 0 && <SignalText signal="server">{errorCount}</SignalText>}</td>
                <td className="num">{routeStats !== undefined && <Duration milliseconds={routeStats.p50} />}</td>
                <td className="num">{routeStats !== undefined && <Duration milliseconds={routeStats.p95} />}</td>
                <td className="num">{routeStats !== undefined && <Duration milliseconds={routeStats.p99} />}</td>
                <td>
                  {isSharedByApps(route.method, route.pattern) ? (
                    <span className="lane-sample-note">shared by several apps</span>
                  ) : (
                    <LaneSample spans={samplesFor(route.method, route.pattern)} />
                  )}
                </td>
                <td className="num" data-testid="n-plus-one-indicator">
                  {route.nPlusOneRequests > 0 && <SignalText signal="slow">{route.nPlusOneRequests}</SignalText>}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const HISTOGRAM_BUCKETS = 32

interface HistogramScale {
  minLog: number
  maxLog: number
}

function histogramScale(durations: number[]): HistogramScale {
  const positive = durations.map((duration) => Math.max(duration, 0.01))
  const minLog = Math.log10(Math.min(...positive))
  const maxLog = Math.log10(Math.max(...positive))
  const padding = Math.max(0.15, (maxLog - minLog) * 0.04)
  return { minLog: minLog - padding, maxLog: maxLog + padding }
}

function logShare(value: number, scale: HistogramScale): number {
  return (Math.log10(Math.max(value, 0.01)) - scale.minLog) / (scale.maxLog - scale.minLog)
}

function decadeTicks(scale: HistogramScale): number[] {
  const ticks: number[] = []
  for (let exponent = Math.ceil(scale.minLog); exponent <= Math.floor(scale.maxLog); exponent += 1) {
    for (const multiplier of [1, 3]) {
      const value = multiplier * 10 ** exponent
      const share = (Math.log10(value) - scale.minLog) / (scale.maxLog - scale.minLog)
      if (share >= 0.04 && share <= 0.94) ticks.push(value)
    }
  }
  return ticks
}

function bucketStart(index: number, scale: HistogramScale): number {
  return 10 ** (scale.minLog + (index / HISTOGRAM_BUCKETS) * (scale.maxLog - scale.minLog))
}

function LatencyHistogram({ spans, p95 }: { spans: Span[]; p95: number | null }): ReactNode {
  const histogram = useMemo(() => {
    if (spans.length === 0) return null
    const scale = histogramScale(spans.map((span) => span.timing.duration))
    const counts = new Array<number>(HISTOGRAM_BUCKETS).fill(0)
    const errors = new Array<number>(HISTOGRAM_BUCKETS).fill(0)
    for (const span of spans) {
      const index = Math.min(HISTOGRAM_BUCKETS - 1, Math.max(0, Math.floor(logShare(span.timing.duration, scale) * HISTOGRAM_BUCKETS)))
      counts[index] = (counts[index] ?? 0) + 1
      if (statusClass(span.statusCode) === '5xx') errors[index] = (errors[index] ?? 0) + 1
    }
    return { scale, counts, errors }
  }, [spans])
  const slowRequestMs = useSlowRequestMs()
  if (histogram === null) return <p className="ledger-note">No requests for this route are stored yet.</p>
  const tallest = Math.max(1, ...histogram.counts)
  const p95Share = p95 === null ? null : logShare(p95, histogram.scale)
  return (
    <figure className="glass histogram" data-testid="route-histogram">
      <div className="histogram-plot">
        <div className="histogram-bars" role="img" aria-label={`latency distribution of ${spans.length} requests`}>
          {histogram.counts.map((count, index) => {
            const errorCount = histogram.errors[index] ?? 0
            return (
              <span key={index} className="histogram-bar" data-slow={bucketStart(index, histogram.scale) >= slowRequestMs} style={{ height: count === 0 ? 0 : `${Math.max((count / tallest) * 100, 2)}%` }}>
                {errorCount > 0 && <span className="histogram-errors" style={{ height: `${(errorCount / count) * 100}%` }} />}
              </span>
            )
          })}
        </div>
        {p95Share !== null && p95Share >= 0 && p95Share <= 1 && p95 !== null && (
          <span className="histogram-marker" data-side={p95Share > 0.55 ? 'left' : 'right'} style={{ left: `${p95Share * 100}%` }}>
            <span className="histogram-marker-label">slowest 5% from {formatMilliseconds(p95)}</span>
          </span>
        )}
      </div>
      <figcaption className="histogram-axis">
        {decadeTicks(histogram.scale).map((tick) => (
          <span key={tick} style={{ left: `${logShare(tick, histogram.scale) * 100}%` }}>
            {formatMilliseconds(tick)}
          </span>
        ))}
      </figcaption>
    </figure>
  )
}

function RouteDetail({ method, pattern, selectedApp, routes, stats }: { method: string; pattern: string; selectedApp: string | null; routes: RouteEntry[]; stats: RouteStatsEntry[] }): ReactNode {
  const { navigate } = useHashRoute()
  const setLoadPrefill = useDashboardStore((state) => state.setLoadPrefill)
  const setRequestFilterPrefill = useDashboardStore((state) => state.setRequestFilterPrefill)
  const [spans, setSpans] = useState<Span[] | null>(null)
  const route = routes.find((entry) => entry.method === method && entry.pattern === pattern && (selectedApp === null || entry.appName === selectedApp))
  const appName = selectedApp ?? route?.appName ?? stats.find((entry) => entry.method === method && entry.routePattern === pattern)?.appName ?? null
  const routeStats = statsFor(stats, appName, method, pattern)
  const statsCount = routeStats?.count ?? 0

  useEffect(() => {
    let cancelled = false
    void api
      .searchSpans({ method, route: pattern, ...(appName === null ? {} : { app: appName }) })
      .then((result) => {
        if (!cancelled) setSpans(result)
      })
      .catch(() => {
        if (!cancelled) setSpans([])
      })
    return () => {
      cancelled = true
    }
  }, [method, pattern, appName, statsCount])

  const slowest = useMemo(() => [...(spans ?? [])].sort((first, second) => second.timing.duration - first.timing.duration).slice(0, 8), [spans])
  const samplePath = spans?.[0]?.actualPath ?? pattern

  const loadTest = () => {
    setLoadPrefill({ method, path: samplePath, p95MaxMs: routeStats === undefined ? null : Math.ceil(routeStats.p95 * 1.5) })
    navigate('/load')
  }
  const showRequests = () => {
    setRequestFilterPrefill({ method, route: pattern, ...(appName === null ? {} : { app: appName }) })
    navigate('/requests')
  }

  const failed = routeStats?.errorCount ?? 0
  const total = routeStats?.count ?? 0

  return (
    <div className="route-detail" data-testid="route-detail">
      <a className="back-link" href="#/routes">
        All routes
      </a>
      <header className="detail-head">
        <h1 className="detail-title">
          <span className="method">{method}</span> <span className="path">{pattern}</span>
        </h1>
        <p className="detail-lede">
          {route !== undefined && (
            <>
              Served by {route.appName}
              {route.sourceFile !== undefined && (
                <>
                  {' '}
                  from <span className="path">{route.sourceFile}</span>
                </>
              )}
              .{' '}
            </>
          )}
          {routeStats === undefined ? (
            <>No requests stored for this route yet.</>
          ) : (
            <>
              <span className="figure">{total}</span> {total === 1 ? 'request' : 'requests'} stored
              {failed > 0 ? (
                <>
                  , <SignalText signal="server">{failed}</SignalText> of them failed with a server error
                </>
              ) : null}
              . Half finished under <span className="figure">{formatMilliseconds(routeStats.p50)}</span>, one in twenty took longer than{' '}
              <Duration milliseconds={routeStats.p95} />, one in a hundred longer than <Duration milliseconds={routeStats.p99} />.
            </>
          )}
        </p>
        {route !== undefined && route.nPlusOneRequests > 0 && (
          <p className="detail-warning">
            {route.nPlusOneRequests} {route.nPlusOneRequests === 1 ? 'request' : 'requests'} ran the same database query in a loop.
          </p>
        )}
        <div className="detail-actions">
          <button type="button" className="key primary" onClick={loadTest} data-testid="load-test-route">
            Load test this route
          </button>
          <button type="button" className="key" onClick={showRequests} data-testid="route-requests">
            Show its requests
          </button>
        </div>
      </header>
      <div className="split">
        <section aria-labelledby="distribution-heading">
          <h2 id="distribution-heading" className="section-title">
            Spread of durations
          </h2>
          {spans === null ? <p className="ledger-note">Loading requests.</p> : <LatencyHistogram spans={spans} p95={routeStats?.p95 ?? null} />}
        </section>
        <section aria-labelledby="slowest-heading">
          <h2 id="slowest-heading" className="section-title">
            Slowest requests
          </h2>
          {slowest.length === 0 ? (
            <p className="ledger-note">{spans === null ? 'Loading requests.' : 'None stored yet.'}</p>
          ) : (
            <ol className="ledger-list" data-testid="route-slowest">
              {slowest.map((span) => (
                <li key={span.id}>
                  <a className="ledger-link ledger-row" href={`#/requests/${span.id}`}>
                    <span className="path">{span.actualPath}</span>
                    <StatusCode code={span.statusCode} />
                    <Duration milliseconds={span.timing.duration} />
                  </a>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    </div>
  )
}

export function Routes({ selectedMethod, selectedPattern, selectedApp }: { selectedMethod: string | null; selectedPattern: string | null; selectedApp: string | null }): ReactNode {
  const routes = useDashboardStore((state) => state.routes)
  const stats = useRouteStats()
  if (selectedMethod !== null && selectedPattern !== null) {
    return <RouteDetail method={selectedMethod} pattern={selectedPattern} selectedApp={selectedApp} routes={routes} stats={stats} />
  }
  if (routes.length === 0 && stats.length === 0) {
    return (
      <div className="state-message">
        <h1 className="verdict-headline">No routes yet</h1>
        <p className="verdict-lede">Routes show up here as soon as an adapter connects and reports the routes your app registered.</p>
      </div>
    )
  }
  return (
    <div className="area-stack">
      <RoutesHeadline routes={routes} stats={stats} />
      <RouteTable routes={sortByAttention(routes, stats)} stats={stats} />
    </div>
  )
}
