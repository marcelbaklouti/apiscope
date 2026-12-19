import { useMemo, useState } from 'react'
import { api } from '../lib/api'
import { useDashboardStore } from '../lib/store'
import { useHashRoute } from '../lib/router'
import { DEFAULT_TARGET_BASE_URL, TARGET_BASE_URL_KEY } from '../lib/stored-state'
import type { ExpectedStatus } from '../lib/types'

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

export function LoadView() {
  const [builder, setBuilder] = useState<BuilderState>({
    name: 'smoke',
    baseUrl: initialBaseUrl(),
    method: 'GET',
    path: '/',
    rps: 50,
    durationMs: 10000,
    warmupMs: 1000,
    p95MaxMs: '',
    expectStatus: ''
  })
  const [error, setError] = useState<string | null>(null)
  const [activeRunId, setActiveRunId] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const progress = useDashboardStore((state) => (activeRunId === null ? undefined : state.progressByRun[activeRunId]))
  const { navigate } = useHashRoute()
  const code = useMemo(() => configCode(builder), [builder])

  const update = (patch: Partial<BuilderState>) => setBuilder((current) => ({ ...current, ...patch }))
  const invalidStatuses = parseExpectedStatuses(builder.expectStatus).invalid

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
      setError(`expected status must be codes like 200 or classes like 2xx, got: ${invalidStatuses.join(', ')}`)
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

  return (
    <div className="grid-2">
      <section className="card">
        <h2>scenario builder</h2>
        <div style={{ display: 'grid', gap: 8 }}>
          <label>
            name <input value={builder.name} onChange={(event) => update({ name: event.target.value })} />
          </label>
          <label>
            base url <input value={builder.baseUrl} onChange={(event) => update({ baseUrl: event.target.value })} />
          </label>
          <label>
            method{' '}
            <select value={builder.method} onChange={(event) => update({ method: event.target.value })}>
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'QUERY'].map((method) => (
                <option key={method}>{method}</option>
              ))}
            </select>
          </label>
          <label>
            path <input value={builder.path} onChange={(event) => update({ path: event.target.value })} />
          </label>
          <label>
            rps{' '}
            <input type="number" value={builder.rps} onChange={(event) => update({ rps: Number(event.target.value) })} />
          </label>
          <label>
            duration ms{' '}
            <input
              type="number"
              value={builder.durationMs}
              onChange={(event) => update({ durationMs: Number(event.target.value) })}
            />
          </label>
          <label>
            warmup ms{' '}
            <input
              type="number"
              value={builder.warmupMs}
              onChange={(event) => update({ warmupMs: Number(event.target.value) })}
            />
          </label>
          <label>
            expected status{' '}
            <input
              aria-label="expected status"
              placeholder="default 2xx, 3xx — e.g. 2xx, 404"
              value={builder.expectStatus}
              onChange={(event) => update({ expectStatus: event.target.value })}
            />
            {invalidStatuses.length > 0 && (
              <span style={{ color: 'var(--status-4xx)' }}>not a status: {invalidStatuses.join(', ')}</span>
            )}
          </label>
          <label>
            p95 budget ms{' '}
            <input value={builder.p95MaxMs} onChange={(event) => update({ p95MaxMs: event.target.value })} />
          </label>
          <button onClick={() => void generateFromTraffic()} disabled={generating} data-testid="generate-from-traffic">
            {generating ? 'generating…' : 'generate from traffic'}
          </button>
          <button className="primary" onClick={() => void start()} data-testid="start-run">
            start run
          </button>
          {error !== null && (
            <div className="banner" data-kind="error">
              {error}
            </div>
          )}
        </div>
        {progress !== undefined && (
          <div style={{ marginTop: 12 }} data-testid="live-run">
            <h3>{progress.finished ? (progress.ok ? 'finished' : 'aborted') : 'running'}</h3>
            <p className="metric">
              {progress.snapshot.totalRequests} requests · {progress.snapshot.errorCount} errors · p95{' '}
              {progress.snapshot.latencyP95.toFixed(1)}ms
            </p>
            {progress.finished && activeRunId !== null && (
              <button onClick={() => navigate(`/runs/${activeRunId}`)}>open result</button>
            )}
          </div>
        )}
      </section>
      <section className="card">
        <h2>apiscope.config.ts</h2>
        <p>the config file stays the source of truth — copy this into your repo</p>
        <pre className="mono" data-testid="config-code">
          {code}
        </pre>
        <button onClick={() => void navigator.clipboard.writeText(code)}>copy</button>
      </section>
    </div>
  )
}
