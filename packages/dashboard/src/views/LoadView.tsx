import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { useDashboardStore } from '../lib/store'
import { useHashRoute } from '../lib/router'
import { DEFAULT_TARGET_BASE_URL, TARGET_BASE_URL_KEY } from '../lib/stored-state'
import { SignalText } from '../components/Signal'
import { formatMilliseconds, relativeTime } from '../lib/format'
import type { ExpectedStatus, RunSummary } from '../lib/types'

interface BuilderState {
  name: string
  baseUrl: string
  method: string
  path: string
  rps: number
  durationMs: number
  warmupMs: number
  p95MaxMs: string
  expectStatus: string
}

const statusClassPattern = /^[1-5]xx$/
const statusCodePattern = /^[1-5]\d\d$/

export function parseExpectedStatuses(input: string): { statuses: ExpectedStatus[]; invalid: string[] } {
  const statuses: ExpectedStatus[] = []
  const invalid: string[] = []
  for (const token of input.split(/[\s,]+/).map((part) => part.trim().toLowerCase()).filter((part) => part !== '')) {
    if (statusClassPattern.test(token)) statuses.push(token as ExpectedStatus)
    else if (statusCodePattern.test(token)) statuses.push(Number(token))
    else invalid.push(token)
  }
  return { statuses, invalid }
}

function initialBaseUrl(): string {
  try {
    return localStorage.getItem(TARGET_BASE_URL_KEY) ?? DEFAULT_TARGET_BASE_URL
  } catch {
    return DEFAULT_TARGET_BASE_URL
  }
}

function scenarioFrom(builder: BuilderState) {
  const { statuses } = parseExpectedStatuses(builder.expectStatus)
  return {
    name: builder.name,
    baseUrl: builder.baseUrl,
    targets: [{ method: builder.method, path: builder.path, ...(statuses.length === 0 ? {} : { expectStatus: statuses }) }],
    model: { kind: 'open' as const, phases: [{ durationMs: builder.durationMs, rps: builder.rps }] },
    warmupMs: builder.warmupMs
  }
}

function configCode(builder: BuilderState): string {
  const assertions = builder.p95MaxMs === '' ? '' : `,\n        assertions: { p95MaxMs: ${builder.p95MaxMs} }`
  const scenarioJson = JSON.stringify(scenarioFrom(builder), null, 2)
    .split('\n')
    .join('\n        ')
  return `import { defineConfig } from 'apiscope'

export default defineConfig({
  ci: {
    readiness: { url: '${builder.baseUrl}/health' },
    scenarios: [
      {
        scenario: ${scenarioJson}${assertions}
      }
    ]
  }
})
`
}

function blank(label: string, widthInCharacters: number): { 'aria-label': string; className: string; style: { width: string } } {
  return { 'aria-label': label, className: 'blank', style: { width: `${widthInCharacters}ch` } }
}

function PastRuns(): ReactNode {
  const [runs, setRuns] = useState<RunSummary[] | null>(null)
  const progressCount = useDashboardStore((state) => Object.keys(state.progressByRun).length)
  const finishedCount = useDashboardStore((state) => Object.values(state.progressByRun).filter((entry) => entry.finished).length)
  useEffect(() => {
    void api.runs().then(setRuns).catch(() => setRuns([]))
  }, [progressCount, finishedCount])
  return (
    <section aria-labelledby="past-runs-heading">
      <h2 id="past-runs-heading" className="section-title">
        Earlier runs
      </h2>
      {runs === null ? (
        <p className="ledger-note">Loading runs.</p>
      ) : runs.length === 0 ? (
        <p className="ledger-note">Nothing yet. The first run you start shows up here.</p>
      ) : (
        <ul className="ledger-list" data-testid="run-list">
          {runs.map((run) => (
            <li key={run.id}>
              <a className="ledger-link ledger-row" href={`#/load/${run.id}`}>
                <span className="ledger-primary">{run.name}</span>
                <span className="ledger-secondary">{relativeTime(run.startedAt, Date.now())}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function LoadView() {
  const [builder, setBuilder] = useState<BuilderState>(() => {
    const prefill = useDashboardStore.getState().loadPrefill
    if (prefill !== null) useDashboardStore.getState().setLoadPrefill(null)
    return {
      name: prefill === null ? 'smoke' : `${prefill.method.toLowerCase()} ${prefill.path}`,
      baseUrl: initialBaseUrl(),
      method: prefill?.method ?? 'GET',
      path: prefill?.path ?? '/',
      rps: 50,
      durationMs: 10000,
      warmupMs: 1000,
      p95MaxMs: prefill?.p95MaxMs === null || prefill?.p95MaxMs === undefined ? '' : String(prefill.p95MaxMs),
      expectStatus: ''
    }
  })
  const [error, setError] = useState<string | null>(null)
  const [activeRunId, setActiveRunId] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [copied, setCopied] = useState(false)
  const progress = useDashboardStore((state) => (activeRunId === null ? undefined : state.progressByRun[activeRunId]))
  const { navigate } = useHashRoute()
  const code = useMemo(() => configCode(builder), [builder])

  const update = (patch: Partial<BuilderState>) => setBuilder((current) => ({ ...current, ...patch }))
  const invalidStatuses = parseExpectedStatuses(builder.expectStatus).invalid
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'QUERY']
  if (!methods.includes(builder.method)) methods.push(builder.method)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  const generateFromTraffic = async () => {
    setError(null)
    setGenerating(true)
    try {
      const generated = await api.scenario({ baseUrl: builder.baseUrl })
      const topTarget = [...generated.scenario.targets].sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))[0]
      const firstPhase = generated.scenario.model.kind === 'open' ? generated.scenario.model.phases[0] : undefined
      update({
        ...(topTarget === undefined ? {} : { method: topTarget.method, path: topTarget.path }),
        ...(firstPhase === undefined ? {} : { rps: firstPhase.rps }),
        ...(generated.assertions.p95MaxMs === undefined ? {} : { p95MaxMs: String(Math.round(generated.assertions.p95MaxMs)) })
      })
    } catch (generateError) {
      setError(generateError instanceof Error ? generateError.message : String(generateError))
    } finally {
      setGenerating(false)
    }
  }

  const start = async () => {
    setError(null)
    if (invalidStatuses.length > 0) {
      setError(`Expected status takes codes like 200 or classes like 2xx. Not valid: ${invalidStatuses.join(', ')}`)
      return
    }
    try {
      localStorage.setItem(TARGET_BASE_URL_KEY, builder.baseUrl)
      const { runId } = await api.startRun({
        scenario: scenarioFrom(builder),
        ...(builder.p95MaxMs === '' ? {} : { assertions: { p95MaxMs: Number(builder.p95MaxMs) } })
      })
      setActiveRunId(runId)
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError))
    }
  }

  const numberInput = (key: 'rps' | 'durationMs' | 'warmupMs', label: string, minimum: number, widthInCharacters: number) => (
    <input {...blank(label, widthInCharacters)} type="number" min={minimum} value={builder[key]} onChange={(event) => update({ [key]: Number(event.target.value) })} />
  )

  return (
    <div className="area-stack load">
      <h1 className="area-title">Load test a route</h1>
      <div className="split split-wide">
        <section aria-labelledby="builder-heading">
          <h2 id="builder-heading" className="visually-hidden">
            Scenario
          </h2>
          <div className="sentence-form">
            <p>
              Send{' '}
              <select {...blank('method', 8)} value={builder.method} onChange={(event) => update({ method: event.target.value })}>
                {methods.map((method) => (
                  <option key={method}>{method}</option>
                ))}
              </select>{' '}
              requests to <input {...blank('path', Math.max(10, builder.path.length + 2))} value={builder.path} onChange={(event) => update({ path: event.target.value })} /> on{' '}
              <input {...blank('app url', Math.max(18, builder.baseUrl.length + 2))} value={builder.baseUrl} onChange={(event) => update({ baseUrl: event.target.value })} />
            </p>
            <p>
              at {numberInput('rps', 'requests per second', 1, 6)} per second for {numberInput('durationMs', 'duration in milliseconds', 100, 8)} ms, after an unmeasured
              warm-up of {numberInput('warmupMs', 'warm-up in milliseconds', 0, 7)} ms.
            </p>
            <p>
              Count{' '}
              <input
                {...blank('expected status', Math.max(12, builder.expectStatus.length + 2))}
                placeholder="2xx, 3xx"
                value={builder.expectStatus}
                onChange={(event) => update({ expectStatus: event.target.value })}
              />{' '}
              as success, and fail the run if one in twenty takes longer than{' '}
              <input {...blank('p95 budget in milliseconds', 7)} inputMode="numeric" placeholder="none" value={builder.p95MaxMs} onChange={(event) => update({ p95MaxMs: event.target.value })} /> ms.
            </p>
            <p>
              Name it <input {...blank('run name', Math.max(10, builder.name.length + 2))} value={builder.name} onChange={(event) => update({ name: event.target.value })} />.
            </p>
            {invalidStatuses.length > 0 && (
              <p className="field-problem" data-tone="warn">
                not a status: {invalidStatuses.join(', ')}. Use codes like 200 or classes like 2xx.
              </p>
            )}
          </div>
          <div className="form-actions">
            <button type="button" className="key primary" onClick={() => void start()} data-testid="start-run">
              Start the run
            </button>
            <button type="button" className="key" onClick={() => void generateFromTraffic()} disabled={generating} data-testid="generate-from-traffic">
              {generating ? 'Reading traffic' : 'Fill in from recent traffic'}
            </button>
          </div>
          {error !== null && (
            <div className="banner" data-kind="error" role="alert">
              {error}
            </div>
          )}
          {progress !== undefined && (
            <div className="live-run" data-testid="live-run" data-state={progress.finished ? (progress.ok ? 'finished' : 'aborted') : 'running'}>
              <p>
                {progress.finished ? (progress.ok ? 'Finished after ' : 'Aborted after ') : 'Running: '}
                <span className="figure">{progress.snapshot.totalRequests}</span> requests,{' '}
                {progress.snapshot.errorCount > 0 ? (
                  <SignalText signal="server">{progress.snapshot.errorCount}</SignalText>
                ) : (
                  <span className="figure">0</span>
                )}{' '}
                failed, p95 <span className="figure">{formatMilliseconds(progress.snapshot.latencyP95)}</span>.
              </p>
              {progress.finished && activeRunId !== null && (
                <button type="button" className="key" onClick={() => navigate(`/load/${activeRunId}`)}>
                  Open the result
                </button>
              )}
            </div>
          )}
          <PastRuns />
        </section>
        <section aria-labelledby="config-heading">
          <div className="section-title-row">
            <h2 id="config-heading" className="section-title">
              The same run as code
            </h2>
            <button type="button" className="key" onClick={() => void navigator.clipboard.writeText(code).then(() => setCopied(true))}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="glass code" data-testid="config-code">
            {code}
          </pre>
          <p className="ledger-note">
            Paste it into <span className="path">apiscope.config.ts</span> and <span className="path">apiscope ci</span> runs it with the same budget on every pull request.
          </p>
        </section>
      </div>
    </div>
  )
}
