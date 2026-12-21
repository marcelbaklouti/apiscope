import type { AssertionOutcome, LoadRunResult } from '@apiscope/load'
import type { DiffOutcome, RouteDrift } from './baseline'

export interface CiScenarioOutcome {
  name: string
  result: LoadRunResult
  assertionOutcomes: AssertionOutcome[]
  diffOutcomes: DiffOutcome[]
}

export interface InsightFailure {
  ruleId: string
  severity: string
  title: string
}

export interface CiReportInput {
  scenarios: CiScenarioOutcome[]
  routeDrift: RouteDrift | null
  failOnRouteDrift: boolean
  insightFailures?: InsightFailure[]
  warnings?: string[]
}

function allChecks(scenario: CiScenarioOutcome): Array<{ name: string; actual: number; limit: number; passed: boolean }> {
  return [...scenario.assertionOutcomes, ...scenario.diffOutcomes]
}

export function reportHasFailures(input: CiReportInput): boolean {
  const checksFailed = input.scenarios.some(
    (scenario) => scenario.result.aborted || allChecks(scenario).some((check) => !check.passed)
  )
  const driftFails =
    input.failOnRouteDrift &&
    input.routeDrift !== null &&
    (input.routeDrift.added.length > 0 || input.routeDrift.removed.length > 0)
  const insightsFail = (input.insightFailures ?? []).length > 0
  return checksFailed || driftFails || insightsFail
}

function formatMs(value: number): string {
  return `${Math.round(value * 10) / 10}ms`
}

export function describeErrors(result: LoadRunResult): string | null {
  if (result.errorCount === 0) return null
  const unexpectedStatuses = Object.entries(result.statusDistribution)
    .filter(([status]) => {
      const code = Number(status)
      return code !== 0 && (code < 200 || code >= 400)
    })
    .sort(([, countA], [, countB]) => countB - countA)
    .map(([status, count]) => `${status} ×${count}`)
  const parts = [`${result.unexpectedStatusCount} unexpected status`, `${result.transportErrorCount} transport errors`]
  const statusList = unexpectedStatuses.length === 0 ? '' : ` (${unexpectedStatuses.join(', ')})`
  return `errors: ${parts.join(', ')}${statusList}; set expectStatus on a target when non-2xx/3xx responses are intended`
}

export function describeDroppedRequests(result: LoadRunResult): string | null {
  const dropped = result.droppedRequests ?? 0
  if (dropped === 0) return null
  return `${dropped} scheduled ${dropped === 1 ? 'request was' : 'requests were'} not sent because the target or the load generator could not keep up; latencies cover only the requests that were sent`
}

export function renderTerminalReport(input: CiReportInput): string {
  const lines: string[] = []
  for (const scenario of input.scenarios) {
    const { latency, achievedRps, errorRate, aborted } = scenario.result
    lines.push(
      `${scenario.name}  p50 ${formatMs(latency.p50)}  p95 ${formatMs(latency.p95)}  p99 ${formatMs(latency.p99)}  rps ${Math.round(achievedRps * 10) / 10}  errors ${(errorRate * 100).toFixed(2)}%${aborted ? '  ABORTED' : ''}`
    )
    const errorBreakdown = describeErrors(scenario.result)
    if (errorBreakdown !== null) lines.push(`  ${errorBreakdown}`)
    const droppedNote = describeDroppedRequests(scenario.result)
    if (droppedNote !== null) lines.push(`  ${droppedNote}`)
    for (const check of allChecks(scenario)) {
      lines.push(`  ${check.passed ? 'PASS' : 'FAIL'}  ${check.name}  actual ${check.actual}  limit ${check.limit}`)
    }
  }
  if (input.routeDrift !== null && (input.routeDrift.added.length > 0 || input.routeDrift.removed.length > 0)) {
    lines.push('route drift:')
    for (const route of input.routeDrift.added) {
      lines.push(`  added ${route.method} ${route.pattern} (${route.appName})`)
    }
    for (const route of input.routeDrift.removed) {
      lines.push(`  removed ${route.method} ${route.pattern} (${route.appName})`)
    }
  }
  for (const finding of input.insightFailures ?? []) {
    lines.push(`FAIL  insight ${finding.severity}: ${finding.title} (${finding.ruleId})`)
  }
  for (const warning of input.warnings ?? []) lines.push(`warning: ${warning}`)
  lines.push(`RESULT: ${reportHasFailures(input) ? 'FAIL' : 'PASS'}`)
  return lines.join('\n')
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function renderMarkdownReport(input: CiReportInput): string {
  const failed = reportHasFailures(input)
  const lines: string[] = [`## apiscope ${failed ? 'FAIL' : 'PASS'}`, '']
  lines.push('| Scenario | p50 | p95 | p99 | req/s | errors | result |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const scenario of input.scenarios) {
    const { latency, achievedRps, errorRate, aborted } = scenario.result
    const scenarioFailed = aborted || allChecks(scenario).some((check) => !check.passed)
    lines.push(
      `| ${escapeMarkdownCell(scenario.name)} | ${formatMs(latency.p50)} | ${formatMs(latency.p95)} | ${formatMs(latency.p99)} | ${Math.round(achievedRps * 10) / 10} | ${(errorRate * 100).toFixed(2)}% | ${aborted ? 'aborted' : scenarioFailed ? 'fail' : 'pass'} |`
    )
  }
  const failedChecks = input.scenarios.flatMap((scenario) =>
    allChecks(scenario)
      .filter((check) => !check.passed)
      .map((check) => `- **${escapeMarkdownCell(scenario.name)}** \`${escapeMarkdownCell(check.name)}\`: actual ${check.actual}, limit ${check.limit}`)
  )
  if (failedChecks.length > 0) lines.push('', '### Failed checks', '', ...failedChecks)
  const errorNotes = input.scenarios
    .map((scenario) => {
      const description = describeErrors(scenario.result)
      return description === null ? null : `- **${escapeMarkdownCell(scenario.name)}** ${escapeMarkdownCell(description)}`
    })
    .filter((note): note is string => note !== null)
  if (errorNotes.length > 0) lines.push('', '### Errors', '', ...errorNotes)
  const droppedNotes = input.scenarios.flatMap((scenario) => {
    const description = describeDroppedRequests(scenario.result)
    return description === null ? [] : [`- **${escapeMarkdownCell(scenario.name)}** ${description}`]
  })
  if (droppedNotes.length > 0) lines.push('', '### Load not applied', '', ...droppedNotes)
  const drift = input.routeDrift
  if (drift !== null && (drift.added.length > 0 || drift.removed.length > 0)) {
    lines.push('', '### Route drift', '')
    for (const route of drift.added) lines.push(`- added \`${route.method} ${escapeMarkdownCell(route.pattern)}\` (${escapeMarkdownCell(route.appName)})`)
    for (const route of drift.removed) lines.push(`- removed \`${route.method} ${escapeMarkdownCell(route.pattern)}\` (${escapeMarkdownCell(route.appName)})`)
  }
  const insightFailures = input.insightFailures ?? []
  if (insightFailures.length > 0) {
    lines.push('', '### Insights', '')
    for (const finding of insightFailures) lines.push(`- ${finding.severity}: ${escapeMarkdownCell(finding.title)} (\`${finding.ruleId}\`)`)
  }
  if ((input.warnings ?? []).length > 0) {
    lines.push('', '### Warnings', '')
    for (const warning of input.warnings ?? []) lines.push(`- ${escapeMarkdownCell(warning)}`)
  }
  return `${lines.join('\n')}\n`
}

export function renderJsonReport(input: CiReportInput): string {
  return JSON.stringify(input, null, 2)
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderJUnitReport(input: CiReportInput): string {
  const suites = input.scenarios.map((scenario) => {
    const checks = allChecks(scenario)
    const failures = checks.filter((check) => !check.passed).length
    const cases = checks
      .map((check) => {
        if (check.passed) return `    <testcase name="${escapeXml(check.name)}"/>`
        return `    <testcase name="${escapeXml(check.name)}">\n      <failure message="actual ${check.actual} exceeds limit ${check.limit}"/>\n    </testcase>`
      })
      .join('\n')
    return `  <testsuite name="${escapeXml(scenario.name)}" tests="${checks.length}" failures="${failures}">\n${cases}\n  </testsuite>`
  })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n${suites.join('\n')}\n</testsuites>\n`
}

export function renderGithubAnnotations(input: CiReportInput): string[] {
  const annotations: string[] = []
  for (const scenario of input.scenarios) {
    for (const check of allChecks(scenario)) {
      if (check.passed) continue
      annotations.push(`::error title=apiscope::${scenario.name}: ${check.name} failed (${check.actual} > ${check.limit})`)
    }
  }
  return annotations
}
