import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createCollector } from '@apiscope/collector'
import { redactHeaders, redactUrlQuery } from '@apiscope/core'
import { evaluateAssertions, runLoadTest, type LoadRunResult, type LoadScenario } from '@apiscope/load'
import {
  baselineFromResults,
  detectRouteDrift,
  diffAgainstBaseline,
  readBaseline,
  writeBaseline,
  type BaselineFile
} from './baseline'
import type { ApiscopeConfig } from './config'
import { prepareDataDirectory, removeAbandonedRunDatabases } from './data-dir'
import { resolveStorage } from './storage'
import {
  renderGithubAnnotations,
  renderJUnitReport,
  renderJsonReport,
  renderMarkdownReport,
  renderTerminalReport,
  reportHasFailures,
  type CiReportInput,
  type CiScenarioOutcome,
  type InsightFailure
} from './report'
import { startWebServer, type StartedWebServer } from './web-server'

const severityRank: Record<string, number> = { advisory: 0, warning: 1, critical: 2 }

export function findingsAtOrAbove<Finding extends { severity: string }>(findings: Finding[], threshold: 'critical' | 'warning'): Finding[] {
  const minimumRank = severityRank[threshold] ?? Number.POSITIVE_INFINITY
  return findings.filter((finding) => (severityRank[finding.severity] ?? -1) >= minimumRank)
}

async function fetchInsightFailures(collectorHttpUrl: string, threshold: 'critical' | 'warning'): Promise<InsightFailure[]> {
  const response = await fetch(`${collectorHttpUrl}/api/insights`)
  if (!response.ok) throw new Error(`insights request failed with status ${response.status}`)
  const body = (await response.json()) as { findings?: Array<{ ruleId: string; severity: string; title: string }> }
  return findingsAtOrAbove(body.findings ?? [], threshold).map((finding) => ({
    ruleId: finding.ruleId,
    severity: finding.severity,
    title: finding.title
  }))
}

async function waitForConnectedAdapter(hasRoutes: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (await hasRoutes()) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 100))
  }
}

export interface CiOptions {
  config: ApiscopeConfig
  cwd: string
  updateBaseline?: boolean
  jsonPath?: string
  junitPath?: string
  emitGithubAnnotations?: boolean
  markdownPath?: string
  scenarioNames?: string[]
  log?: (line: string) => void
}

export interface CiRun {
  exitCode: 0 | 1 | 2
  reportText: string
}

export async function waitForReadiness(url: string, timeoutMs: number, intervalMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.status < 500) return true
    } catch {}
    await new Promise((resolveSleep) => setTimeout(resolveSleep, intervalMs))
  }
  return false
}

function writeFileEnsured(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function deleteRunDatabase(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      rmSync(`${dbPath}${suffix}`, { force: true, maxRetries: 3 })
    } catch {}
  }
}

export function scenarioForStorage(scenario: LoadScenario): LoadScenario {
  const { hooksModule: _hooksModule, allowRemoteHosts: _allowRemoteHosts, ...stored } = scenario
  return {
    ...stored,
    targets: scenario.targets.map((target) => ({
      ...target,
      path: redactUrlQuery(target.path),
      ...(target.headers === undefined ? {} : { headers: redactHeaders(target.headers).headers })
    }))
  }
}

export async function runCi(options: CiOptions): Promise<CiRun> {
  const log = options.log ?? ((line: string) => console.log(line))
  const ci = options.config.ci
  if (ci === undefined) {
    const message = 'no ci section in apiscope config'
    log(message)
    return { exitCode: 2, reportText: message }
  }
  const requestedNames = options.scenarioNames ?? []
  const unknownNames = requestedNames.filter((name) => !ci.scenarios.some((entry) => entry.scenario.name === name))
  if (unknownNames.length > 0) {
    const message = `unknown scenario ${unknownNames.join(', ')}; available: ${ci.scenarios.map((entry) => entry.scenario.name).join(', ')}`
    log(message)
    return { exitCode: 2, reportText: message }
  }
  const selectedScenarios =
    requestedNames.length === 0 ? ci.scenarios : ci.scenarios.filter((entry) => requestedNames.includes(entry.scenario.name))
  const readinessTimeoutMs = ci.readiness.timeoutMs ?? 60000
  const readinessIntervalMs = ci.readiness.intervalMs ?? 500
  const storage = options.config.collector?.storage
  const store = await resolveStorage(storage)
  const dataDirectory = join(options.cwd, '.apiscope')
  const dbPath = join(dataDirectory, `ci-${process.pid}-${randomUUID()}.db`)
  if (storage === undefined) {
    prepareDataDirectory(dataDirectory)
    removeAbandonedRunDatabases(dataDirectory)
  }
  const collector = createCollector({
    dbPath,
    port: ci.collectorPort ?? options.config.collector?.port ?? 4620,
    ...(store === undefined ? {} : { store })
  })
  let address: { host: string; port: number }
  try {
    address = await collector.listen()
  } catch (error) {
    const message = `could not start the ci collector: ${error instanceof Error ? error.message : String(error)}; set ci.collectorPort to a free port`
    log(message)
    await collector.close().catch(() => {})
    if (storage === undefined) deleteRunDatabase(dbPath)
    return { exitCode: 2, reportText: message }
  }
  const collectorUrl = `ws://${address.host}:${address.port}`
  log(`APISCOPE_COLLECTOR_URL=${collectorUrl}`)
  let webServer: StartedWebServer | null = null
  const warnings: string[] = []
  const stopOnSignal = (signal: NodeJS.Signals): void => {
    void Promise.allSettled([webServer?.stop(), collector.close()]).then(() => {
      if (storage === undefined) deleteRunDatabase(dbPath)
      process.exit(signal === 'SIGINT' ? 130 : 143)
    })
  }
  process.once('SIGINT', stopOnSignal)
  process.once('SIGTERM', stopOnSignal)
  try {
    if (ci.webServer !== undefined) {
      const alreadyRunning = await waitForReadiness(ci.readiness.url, 1, readinessIntervalMs)
      if (alreadyRunning && ci.webServer.reuseExisting !== true) {
        const message = `target already running at ${ci.readiness.url}; stop it or set ci.webServer.reuseExisting to true`
        log(message)
        return { exitCode: 2, reportText: message }
      }
      if (!alreadyRunning) {
        log(`starting web server: ${ci.webServer.command}`)
        webServer = startWebServer(ci.webServer, resolve(options.cwd, ci.webServer.cwd ?? '.'), { APISCOPE_COLLECTOR_URL: collectorUrl, APISCOPE_ENABLED: 'true' }, log)
      }
    }
    const ready = await waitForReadiness(ci.readiness.url, readinessTimeoutMs, readinessIntervalMs)
    if (!ready) {
      const exitNote = webServer?.exited() === true ? ` (web server stopped: ${webServer.exitDescription()})` : ''
      const message = `target not ready: ${ci.readiness.url}${exitNote}`
      log(message)
      return { exitCode: 2, reportText: message }
    }
    const adapterConnected = await waitForConnectedAdapter(
      async () => (await collector.store.listRoutes()).length > 0,
      ci.adapterTimeoutMs ?? 5000
    )
    if (!adapterConnected) {
      warnings.push(
        `no apiscope adapter connected to ${collectorUrl}; route drift and span capture are disabled. Start the app with APISCOPE_COLLECTOR_URL=${collectorUrl} or use ci.webServer`
      )
    }
    const scenarios: CiScenarioOutcome[] = []
    const results: Array<{ name: string; result: LoadRunResult }> = []
    for (const entry of selectedScenarios) {
      log(`running scenario ${entry.scenario.name}`)
      const result = await runLoadTest(entry.scenario)
      await collector.store.insertLoadRun({
        id: randomUUID(),
        name: entry.scenario.name,
        startedAt: Date.now(),
        scenarioJson: JSON.stringify(scenarioForStorage(entry.scenario)),
        resultJson: JSON.stringify(result)
      })
      results.push({ name: entry.scenario.name, result })
      scenarios.push({ name: entry.scenario.name, result, assertionOutcomes: [], diffOutcomes: [] })
    }
    const currentRoutes = (await collector.store.listRoutes()).map((route) => ({
      appName: route.appName,
      method: route.method,
      pattern: route.pattern
    }))
    const baselinePath = ci.baselinePath === undefined ? null : resolve(options.cwd, ci.baselinePath)

    if (options.updateBaseline === true) {
      if (baselinePath === null) {
        const message = 'updateBaseline requires ci.baselinePath'
        log(message)
        return { exitCode: 2, reportText: message }
      }
      writeBaseline(baselinePath, baselineFromResults(results, currentRoutes))
      const message = `baseline written to ${baselinePath}`
      log(message)
      return { exitCode: 0, reportText: message }
    }

    const baseline: BaselineFile | null = baselinePath === null ? null : readBaseline(baselinePath)
    if (baselinePath !== null && baseline === null) {
      warnings.push(`no baseline found at ${baselinePath}, so results were not compared; create it with apiscope ci --update-baseline and commit the file`)
    }
    for (const scenario of scenarios) {
      const entry = ci.scenarios.find((candidate) => candidate.scenario.name === scenario.name)
      scenario.assertionOutcomes = evaluateAssertions(scenario.result, entry?.assertions ?? {})
      scenario.diffOutcomes =
        baseline === null ? [] : diffAgainstBaseline(scenario.name, scenario.result, baseline, ci.tolerances ?? {})
    }
    const insightFailures =
      ci.failOnInsights === undefined ? [] : await fetchInsightFailures(`http://${address.host}:${address.port}`, ci.failOnInsights)
    const reportInput: CiReportInput = {
      scenarios,
      routeDrift: baseline === null || !adapterConnected ? null : detectRouteDrift(baseline, currentRoutes),
      failOnRouteDrift: ci.failOnRouteDrift ?? false,
      insightFailures,
      warnings
    }
    const reportText = renderTerminalReport(reportInput)
    log(reportText)
    if (options.jsonPath !== undefined) writeFileEnsured(resolve(options.cwd, options.jsonPath), renderJsonReport(reportInput))
    if (options.junitPath !== undefined) writeFileEnsured(resolve(options.cwd, options.junitPath), renderJUnitReport(reportInput))
    const markdown = renderMarkdownReport(reportInput)
    if (options.markdownPath !== undefined) writeFileEnsured(resolve(options.cwd, options.markdownPath), markdown)
    const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY
    if (stepSummaryPath !== undefined && stepSummaryPath !== '') appendFileSync(stepSummaryPath, markdown)
    if (options.emitGithubAnnotations === true || process.env.GITHUB_ACTIONS === 'true') {
      for (const annotation of renderGithubAnnotations(reportInput)) log(annotation)
    }
    return { exitCode: reportHasFailures(reportInput) ? 1 : 0, reportText }
  } catch (error) {
    const message = `ci run failed: ${error instanceof Error ? error.message : String(error)}`
    log(message)
    return { exitCode: 2, reportText: message }
  } finally {
    process.off('SIGINT', stopOnSignal)
    process.off('SIGTERM', stopOnSignal)
    await webServer?.stop()
    try {
      await collector.close()
    } finally {
      if (storage === undefined) deleteRunDatabase(dbPath)
    }
  }
}
