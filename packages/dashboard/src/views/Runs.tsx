import { useEffect, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { SignalText, StatusCode } from '../components/Signal'
import { formatMilliseconds } from '../lib/format'
import type { RunDetail, RunSummary } from '../lib/types'

function formatAssertionValue(name: string, value: number): string {
  if (name.endsWith('errorRateMax')) return `${(value * 100).toFixed(2)}%`
  if (name.endsWith('achievedRpsMin')) return `${value.toFixed(1)} rps`
  if (name.endsWith(' requests') || name === 'droppedRequests') return value.toLocaleString()
  return formatMilliseconds(value)
}

const ASSERTION_LABELS: Record<string, string> = {
  p50MaxMs: 'p50 at most',
  p95MaxMs: 'p95 at most',
  p99MaxMs: 'p99 at most',
  errorRateMax: 'Error rate at most',
  droppedRequests: 'Requests not sent',
  achievedRpsMin: 'Rate at least',
  requests: 'Received requests'
}

function describeAssertion(name: string): { target: string | null; check: string } {
  const separator = name.lastIndexOf(' ')
  const key = separator === -1 ? name : name.slice(separator + 1)
  const target = separator === -1 ? null : name.slice(0, separator)
  return { target, check: ASSERTION_LABELS[key] ?? key }
}

function verdictOf(detail: RunDetail): { label: string; tone: 'pass' | 'fail' | 'warn' | 'neutral' } {
  if (detail.result.aborted) return { label: 'was aborted', tone: 'fail' }
  const outcomes = detail.assertionOutcomes ?? []
  const failed = outcomes.filter((outcome) => !outcome.passed).length
  if (failed > 0) return { label: `broke ${failed} of ${outcomes.length} ${outcomes.length === 1 ? 'budget' : 'budgets'}`, tone: 'fail' }
  if (detail.result.degraded) return { label: 'finished, but the load generator fell behind', tone: 'warn' }
  if (outcomes.length > 0) return { label: `stayed within ${outcomes.length === 1 ? 'its budget' : `all ${outcomes.length} budgets`}`, tone: 'pass' }
  return { label: 'finished', tone: 'neutral' }
}

function PercentileLadder({ detail }: { detail: RunDetail }): ReactNode {
  const { latency } = detail.result
  const rows: Array<[string, number]> = [
    ['p50', latency.p50],
    ['p90', latency.p90],
    ['p95', latency.p95],
    ['p99', latency.p99],
    ['p99.9', latency.p999],
    ['max', latency.max]
  ]
  const budget = detail.assertions?.p95MaxMs ?? null
  const ceiling = Math.max(latency.max, budget ?? 0, 0.001)
  return (
    <div className="glass ladder" data-testid="run-latency">
      {rows.map(([label, value]) => (
        <div className="ladder-row" key={label}>
          <span className="ladder-label">{label}</span>
          <span className="ladder-track">
            <span className="ladder-bar" data-over-budget={label === 'p95' && budget !== null && value > budget} style={{ width: `${Math.max((value / ceiling) * 100, 0.5)}%` }} />
            {budget !== null && label === 'p95' && (
              <span className="ladder-budget" style={{ left: `${(budget / ceiling) * 100}%` }}>
                <span className="ladder-budget-label">budget {formatMilliseconds(budget)}</span>
              </span>
            )}
          </span>
          <span className="figure">{formatMilliseconds(value)}</span>
        </div>
      ))}
      <p className="ladder-note">
        Mean <span className="figure">{formatMilliseconds(latency.mean)}</span>
      </p>
    </div>
  )
}

function Comparison({ detail, runs }: { detail: RunDetail; runs: RunSummary[] }): ReactNode {
  const [compareId, setCompareId] = useState('')
  const [compare, setCompare] = useState<RunDetail | null>(null)
  useEffect(() => {
    if (compareId === '') {
      setCompare(null)
      return
    }
    void api.runById(compareId).then(setCompare).catch(() => setCompare(null))
  }, [compareId])
  const others = runs.filter((run) => run.id !== detail.id)
  if (others.length === 0) return null
  return (
    <section aria-labelledby="compare-heading">
      <div className="section-title-row">
        <h2 id="compare-heading" className="section-title">
          Compare with another run
        </h2>
        <select aria-label="run to compare with" value={compareId} onChange={(event) => setCompareId(event.target.value)}>
          <option value="">Pick a run</option>
          {others.map((run) => (
            <option key={run.id} value={run.id}>
              {run.name}, {new Date(run.startedAt).toLocaleTimeString()}
            </option>
          ))}
        </select>
      </div>
      {compare !== null && (
        <table className="ledger-table">
          <thead>
            <tr>
              <th></th>
              <th className="num">This run</th>
              <th className="num">{compare.name}</th>
              <th className="num">Change</th>
            </tr>
          </thead>
          <tbody>
            {(['p50', 'p95', 'p99'] as const).map((quantileName) => {
              const delta = detail.result.latency[quantileName] - compare.result.latency[quantileName]
              return (
                <tr key={quantileName}>
                  <td>{quantileName}</td>
                  <td className="num">{formatMilliseconds(detail.result.latency[quantileName])}</td>
                  <td className="num">{formatMilliseconds(compare.result.latency[quantileName])}</td>
                  <td className="num">
                    <span data-tone={delta > 0 ? 'warn' : 'pass'}>
                      {delta > 0 ? 'slower by ' : 'faster by '}
                      {formatMilliseconds(Math.abs(delta))}
                    </span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </section>
  )
}

export function Runs({ runId }: { runId: string }) {
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [detail, setDetail] = useState<RunDetail | null | undefined>(undefined)

  useEffect(() => {
    void api.runs().then(setRuns).catch(() => setRuns([]))
    setDetail(undefined)
    void api.runById(runId).then(setDetail).catch(() => setDetail(null))
  }, [runId])

  if (detail === undefined) return <p className="ledger-note">Loading the run.</p>
  if (detail === null) {
    return (
      <div className="state-message">
        <h1 className="verdict-headline">This run is gone</h1>
        <p className="verdict-lede">
          It was stored in a collector database that no longer has it. <a className="text-link" href="#/load">Go back to load tests</a>
        </p>
      </div>
    )
  }

  const verdict = verdictOf(detail)
  const outcomes = detail.assertionOutcomes ?? []
  const statusEntries = Object.entries(detail.result.statusDistribution)

  return (
    <div className="area-stack" data-testid="run-detail">
      <a className="back-link" href="#/load">
        Load tests
      </a>
      <header className="detail-head">
        <h1 className="detail-title">
          {detail.name} <span data-tone={verdict.tone}>{verdict.label}</span>
        </h1>
        <p className="detail-lede">
          Started {new Date(detail.startedAt).toLocaleString()}. Sent <span className="figure">{detail.result.totalRequests.toLocaleString()}</span> requests at{' '}
          <span className="figure">{detail.result.achievedRps.toFixed(1)}</span>
          {detail.result.targetRps !== null && (
            <>
              {' '}
              of the planned <span className="figure">{detail.result.targetRps}</span>
            </>
          )}{' '}
          per second.{' '}
          {detail.result.errorRate > 0 ? (
            <>
              <SignalText signal="server">{(detail.result.errorRate * 100).toFixed(2)}%</SignalText> of them failed.
            </>
          ) : (
            <>None failed.</>
          )}{' '}
          One in twenty took longer than <span className="figure">{formatMilliseconds(detail.result.latency.p95)}</span>.
        </p>
        {(detail.result.droppedRequests ?? 0) > 0 && (
          <p className="detail-warning" data-testid="run-dropped-requests">
            {(detail.result.droppedRequests ?? 0).toLocaleString()} requests were never sent, because the app fell too far behind the planned rate.
          </p>
        )}
        <div className="detail-actions">
          <a className="key" href={`#/requests/run/${detail.result.runId}`} data-testid="view-run-spans">
            Show the requests of this run
          </a>
        </div>
      </header>
      <div className="split">
        <section aria-labelledby="budget-heading">
          <h2 id="budget-heading" className="section-title">
            Budgets
          </h2>
          {outcomes.length === 0 ? (
            <p className="ledger-note">This run had no budgets. Add a p95 budget to the scenario so CI fails when the route gets slower.</p>
          ) : (
            <table className="ledger-table" data-testid="run-assertions">
              <thead>
                <tr>
                  <th>Budget</th>
                  <th className="num">Limit</th>
                  <th className="num">Actual</th>
                  <th className="num">Result</th>
                </tr>
              </thead>
              <tbody>
                {outcomes.map((outcome) => (
                  <tr key={outcome.name}>
                    <td>
                      {describeAssertion(outcome.name).check}
                      {describeAssertion(outcome.name).target !== null && <span className="route-source">{describeAssertion(outcome.name).target}</span>}
                    </td>
                    <td className="num">{formatAssertionValue(outcome.name, outcome.limit)}</td>
                    <td className="num">{formatAssertionValue(outcome.name, outcome.actual)}</td>
                    <td className="num">
                      <span data-tone={outcome.passed ? 'pass' : 'fail'}>{outcome.passed ? 'kept' : 'broken'}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3 className="section-title section-gap">Responses</h3>
          <ul className="tally" data-testid="run-status-distribution">
            {statusEntries.length === 0 && <li>No responses.</li>}
            {statusEntries.map(([status, count]) => (
              <li key={status}>
                <span className="figure">{count.toLocaleString()}</span> answered <StatusCode code={Number(status)} />
              </li>
            ))}
            {detail.result.transportErrorCount > 0 && (
              <li data-tone="fail">
                <span className="figure">{detail.result.transportErrorCount}</span> connection errors
              </li>
            )}
            {detail.result.unexpectedStatusCount > 0 && (
              <li data-tone="warn">
                <span className="figure">{detail.result.unexpectedStatusCount}</span> with an unexpected status
              </li>
            )}
          </ul>
        </section>
        <section aria-labelledby="latency-heading">
          <h2 id="latency-heading" className="section-title">
            Latency by percentile
          </h2>
          <PercentileLadder detail={detail} />
        </section>
      </div>
      <section aria-labelledby="targets-heading">
        <h2 id="targets-heading" className="section-title">
          Per target
        </h2>
        <div className="table-scroll">
          <table className="ledger-table" data-testid="run-per-target">
            <thead>
              <tr>
                <th>Target</th>
                <th className="num">Requests</th>
                <th className="num">Errors</th>
                <th className="num">p50</th>
                <th className="num">p95</th>
                <th className="num">p99</th>
              </tr>
            </thead>
            <tbody>
              {detail.result.perTarget.map((target) => (
                <tr key={target.label}>
                  <td className="path">{target.label}</td>
                  <td className="num">{target.count}</td>
                  <td className="num">
                    {(target.errorRate ?? 0) > 0 ? <SignalText signal="server">{((target.errorRate ?? 0) * 100).toFixed(2)}%</SignalText> : 'none'}
                  </td>
                  <td className="num">{formatMilliseconds(target.p50 ?? 0)}</td>
                  <td className="num">{formatMilliseconds(target.p95)}</td>
                  <td className="num">{formatMilliseconds(target.p99 ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <Comparison detail={detail} runs={runs} />
      <p className="detail-footnote">
        Generator health: event loop lag p99 <span className="figure">{formatMilliseconds(detail.result.workerHealth.eventLoopLagP99Ms)}</span>, largest send delay{' '}
        <span className="figure">{formatMilliseconds(detail.result.workerHealth.maxScheduleDeviationMs)}</span>.
      </p>
    </div>
  )
}
