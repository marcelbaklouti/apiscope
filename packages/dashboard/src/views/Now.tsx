import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { useDashboardStore } from '../lib/store'
import type { Finding } from '../lib/types'
import { FindingCard } from '../components/FindingCard'
import { HealthVerdict } from '../components/HealthVerdict'
import { useTrafficReadouts } from '../components/Scope'
import { Duration, StatusCode } from '../components/Signal'

const REFRESH_INTERVAL_MS = 4000
const URGENCY_GROUPS: Array<{ severity: Finding['severity']; label: string }> = [
  { severity: 'critical', label: 'Fix now' },
  { severity: 'warning', label: 'Worth fixing' },
  { severity: 'advisory', label: 'Good to know' }
]

function findingKey(finding: Finding): string {
  return JSON.stringify([finding.ruleId, finding.scope.appName, finding.scope.routePattern])
}

function groupByUrgency(findings: Finding[]): Array<{ severity: Finding['severity']; label: string; findings: Finding[] }> {
  return URGENCY_GROUPS.map((group) => ({ ...group, findings: findings.filter((finding) => finding.severity === group.severity) })).filter(
    (group) => group.findings.length > 0
  )
}

function useAppLabel(): string {
  const apps = useDashboardStore((state) => state.apps)
  const connected = apps.filter((app) => app.connected)
  if (connected.length === 1 && connected[0] !== undefined) return connected[0].name
  if (connected.length > 1) return `your ${connected.length} apps`
  return 'your app'
}

function useInsightsFeed(): void {
  const spanCount = useDashboardStore((state) => state.spans.length)
  const setInsights = useDashboardStore((state) => state.setInsights)
  const setInsightsLoading = useDashboardStore((state) => state.setInsightsLoading)
  const setInsightsError = useDashboardStore((state) => state.setInsightsError)
  const hasLoadedOnce = useRef(false)
  const lastFetchAt = useRef(0)

  useEffect(() => {
    let cancelled = false
    const load = () => {
      lastFetchAt.current = Date.now()
      if (!hasLoadedOnce.current) setInsightsLoading(true)
      api
        .insights()
        .then((response) => {
          if (cancelled) return
          hasLoadedOnce.current = true
          setInsights(response)
        })
        .catch(() => {
          if (cancelled) return
          hasLoadedOnce.current = true
          setInsightsError('The advisor could not read the collector.')
        })
    }
    load()
    const interval = setInterval(() => {
      if (Date.now() - lastFetchAt.current >= REFRESH_INTERVAL_MS - 50) load()
    }, REFRESH_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [setInsights, setInsightsError, setInsightsLoading])

  useEffect(() => {
    if (!hasLoadedOnce.current) return
    if (Date.now() - lastFetchAt.current < 1500) return
    lastFetchAt.current = Date.now()
    api
      .insights()
      .then((response) => setInsights(response))
      .catch(() => setInsightsError('The advisor could not read the collector.'))
  }, [spanCount, setInsights, setInsightsError])
}

function StateMessage({ testId, title, children, tone }: { testId: string; title: string; children: ReactNode; tone?: 'error' }): ReactNode {
  return (
    <div className="state-message" data-testid={testId} data-tone={tone} role="status">
      <h1 className="verdict-headline">{title}</h1>
      <p className="verdict-lede">{children}</p>
    </div>
  )
}

function Findings(): ReactNode {
  const insights = useDashboardStore((state) => state.insights)
  const insightsLoading = useDashboardStore((state) => state.insightsLoading)
  const insightsError = useDashboardStore((state) => state.insightsError)
  const dismissed = useDashboardStore((state) => state.insightsDismissed)
  const dismissFinding = useDashboardStore((state) => state.dismissFinding)
  const restoreDismissed = useDashboardStore((state) => state.restoreDismissed)
  const readouts = useTrafficReadouts()
  const appLabel = useAppLabel()
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set())

  const visibleFindings = useMemo(() => {
    if (insights === null) return []
    return insights.findings.filter((finding) => !dismissed.includes(findingKey(finding)))
  }, [insights, dismissed])

  const showApp = new Set(insights?.findings.map((finding) => finding.scope.appName)).size > 1

  const toggle = (key: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const failure = insights?.error ?? insightsError
  if (insights === null && (insightsLoading || failure === null)) {
    return (
      <div aria-busy="true">
        <StateMessage testId="insights-loading" title="Reading your traffic">
          Checking recent requests, downstream calls and route timings.
        </StateMessage>
      </div>
    )
  }
  if (failure !== null && failure !== undefined) {
    return (
      <StateMessage testId="insights-error" title="The advisor could not run" tone="error">
        It could not read the collector. It tries again with the next request your app receives.
      </StateMessage>
    )
  }
  if (insights === null) return null
  if (!insights.advisorEnabled) {
    return (
      <StateMessage testId="insights-disabled" title="The advisor is off">
        Turn on the advisor block in apiscope.config.ts to get fixes on this page.
      </StateMessage>
    )
  }
  if (insights.insufficientData) {
    return (
      <StateMessage testId="insights-insufficient" title="Not enough traffic yet">
        Send a few dozen requests to your app. The advisor turns them into fixes you can paste.
      </StateMessage>
    )
  }

  const restore =
    dismissed.length > 0 ? (
      <button type="button" className="text-button" data-testid="insights-restore" onClick={restoreDismissed}>
        Show {dismissed.length} hidden
      </button>
    ) : null

  const groups = groupByUrgency(visibleFindings)

  if (visibleFindings.length === 0) {
    return (
      <>
        <HealthVerdict findings={[]} readouts={readouts} appLabel={appLabel} />
        <div data-testid="insights-empty">
          <p className="passed-intro">These checks ran against recent traffic and found nothing:</p>
          <ul className="passed-list" data-testid="insights-checked">
            {insights.rulesRun.map((rule) => (
              <li key={rule}>{rule}</li>
            ))}
          </ul>
          {restore}
        </div>
      </>
    )
  }

  return (
    <>
      <HealthVerdict findings={visibleFindings} readouts={readouts} appLabel={appLabel} />
      <div className="finding-groups" data-testid="insights-list">
        {groups.map((group, groupIndex) => (
          <section key={group.severity} aria-labelledby={`findings-${group.severity}`}>
            <h2 className="finding-severity" id={`findings-${group.severity}`} data-testid="finding-severity" data-severity={group.severity}>
              {group.label} <span className="finding-count">{group.findings.length}</span>
            </h2>
            <ol className="findings">
              {group.findings.map((finding, index) => {
                const key = findingKey(finding)
                return (
                  <FindingCard
                    key={key}
                    finding={finding}
                    showApp={showApp}
                    rank={index + 1}
                    isPrimary={groupIndex === 0 && index === 0}
                    expanded={expandedKeys.has(key)}
                    onToggle={() => toggle(key)}
                    onDismiss={() => dismissFinding(key)}
                  />
                )
              })}
            </ol>
          </section>
        ))}
      </div>
      {restore}
    </>
  )
}

function AppsList(): ReactNode {
  const apps = useDashboardStore((state) => state.apps)
  return (
    <section className="ledger" aria-labelledby="apps-heading">
      <h2 id="apps-heading">Apps</h2>
      {apps.length === 0 ? (
        <p className="ledger-note">No app has connected yet. Add the one-line adapter to your app, then send it a request.</p>
      ) : (
        <ul className="ledger-list">
          {apps.map((app) => (
            <li key={app.name} data-testid="app-row" data-connected={app.connected}>
              <span className="ledger-primary app-name" data-connected={app.connected}>
                {app.name}
              </span>
              <span className="ledger-secondary">
                {app.framework ?? 'unknown framework'} on {app.runtime ?? 'unknown runtime'}, {app.connected ? 'sending' : 'quiet'}
                {app.droppedCount > 0 && <>, <span data-tone="warn">lost {app.droppedCount} events</span></>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function LatestErrors(): ReactNode {
  const spans = useDashboardStore((state) => state.spans)
  const recentErrors = useMemo(() => spans.filter((span) => span.statusCode >= 500).slice(0, 5), [spans])
  return (
    <section className="ledger" aria-labelledby="errors-heading">
      <h2 id="errors-heading">Latest server errors</h2>
      {recentErrors.length === 0 ? (
        <p className="ledger-note">None among the stored requests.</p>
      ) : (
        <ul className="ledger-list">
          {recentErrors.map((span) => (
            <li key={span.id}>
              <a className="ledger-link" href={`#/requests/${span.id}`}>
                <span className="ledger-primary">
                  <span className="method">{span.method}</span> <span className="path">{span.actualPath}</span>
                </span>
                <span className="ledger-secondary">
                  <StatusCode code={span.statusCode} /> after <Duration milliseconds={span.timing.duration} />
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function StoredTraffic(): ReactNode {
  const total = useDashboardStore((state) => state.spans.length)
  const routeCount = useDashboardStore((state) => state.routes.length)
  return (
    <p className="ledger-note" data-testid="span-count">
      The dashboard holds <span className="figure">{total.toLocaleString()}</span> {total === 1 ? 'request' : 'requests'} across{' '}
      <span className="figure">{routeCount}</span> {routeCount === 1 ? 'route' : 'routes'}.
    </p>
  )
}

export function Now(): ReactNode {
  useInsightsFeed()
  return (
    <div className="now">
      <section className="now-main" aria-label="what to fix">
        <Findings />
      </section>
      <aside className="now-side">
        <LatestErrors />
        <AppsList />
        <StoredTraffic />
      </aside>
    </div>
  )
}
