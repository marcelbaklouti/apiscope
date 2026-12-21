import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { RequestSpan } from '@apiscope/core'
import { generateScenario, spansFromHar, type GeneratedScenario, type HarLog } from '@apiscope/load'
import { resolveConfig } from './cli'
import { collectorHttpUrl, rebuildGeneratedScenario } from './collector-scenario'
import type { ApiscopeConfig } from './config'
import { resolveStorage } from './storage'

const durationUnitMs: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000 }

export function parseDurationMs(value: string): number {
  const match = value.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/)
  if (match === null) throw new Error(`invalid duration: ${value}`)
  const amount = Number(match[1])
  const unit = match[2] ?? 'ms'
  return amount * (durationUnitMs[unit] ?? 1)
}

async function fetchFromRunningCollector(
  collectorUrl: string,
  windowMs: number,
  baseUrl: string,
  shape: 'steady' | 'ramp'
): Promise<GeneratedScenario | null> {
  const query = new URLSearchParams({ windowMs: String(windowMs), baseUrl, shape })
  let answer: unknown
  try {
    const response = await fetch(`${collectorUrl}/api/scenario?${query.toString()}`)
    if (!response.ok) return null
    answer = await response.json()
  } catch {
    return null
  }
  return rebuildGeneratedScenario(answer, baseUrl, collectorUrl)
}

async function generateFromConfiguredStore(
  config: ApiscopeConfig,
  windowMs: number,
  baseUrl: string,
  shape: 'steady' | 'ramp'
): Promise<GeneratedScenario> {
  const store = await resolveStorage(config.collector?.storage)
  if (store === undefined) throw new Error('no collector is running and no collector.storage is configured')
  await store.init()
  try {
    const recentSpans: RequestSpan[] = await store.recentSpans(1000)
    const cutoff = Date.now() - windowMs
    const spansInWindow = recentSpans.filter((span) => span.timing.start >= cutoff)
    return generateScenario({ spans: spansInWindow, baseUrl, shape })
  } finally {
    await store.close()
  }
}

async function generateFromTraffic(input: GenerateScenarioCommandInput, cwd: string): Promise<GeneratedScenario> {
  const windowMs = parseDurationMs(input.window)
  let config: ApiscopeConfig = {}
  let configFailure: { error: unknown } | null = null
  try {
    config = await resolveConfig(input.configPath, cwd)
  } catch (error) {
    if (input.configPath !== null) throw error
    configFailure = { error }
  }
  const fromCollector = await fetchFromRunningCollector(collectorHttpUrl(config), windowMs, input.baseUrl, input.shape)
  if (fromCollector !== null) return fromCollector
  if (configFailure !== null) throw configFailure.error
  return generateFromConfiguredStore(config, windowMs, input.baseUrl, input.shape)
}

export function scenarioConfigModule(generated: GeneratedScenario): string {
  const scenarioJson = JSON.stringify(generated.scenario, null, 2)
  const assertionsJson = JSON.stringify(
    {
      p95MaxMs: generated.assertions.p95MaxMs,
      errorRateMax: generated.assertions.errorRateMax,
      ...(generated.assertions.targets === undefined ? {} : { targets: generated.assertions.targets })
    },
    null,
    2
  )
  return `import { defineConfig } from 'apiscope'

export default defineConfig({
  ci: {
    readiness: { url: ${JSON.stringify(`${generated.scenario.baseUrl}/health`)} },
    scenarios: [
      {
        scenario: ${scenarioJson},
        assertions: ${assertionsJson}
      }
    ]
  }
})
`
}

export interface GenerateScenarioCommandInput {
  configPath: string | null
  window: string
  baseUrl: string
  shape: 'steady' | 'ramp'
  out: string
  fromHar?: string
}

function generateFromHar(harPath: string, baseUrl: string, shape: 'steady' | 'ramp'): GeneratedScenario {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(harPath, 'utf8'))
  } catch (error) {
    throw new Error(`could not read HAR file ${harPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const spans = spansFromHar(parsed as HarLog, { origin: baseUrl })
  if (spans.length === 0) {
    throw new Error(`no API requests to ${new URL(baseUrl).origin} found in ${harPath}; check --base-url matches the origin recorded in the HAR`)
  }
  return generateScenario({ spans, baseUrl, shape })
}

export async function generateScenarioCommand(input: GenerateScenarioCommandInput, cwd: string): Promise<void> {
  const generated =
    input.fromHar === undefined ? await generateFromTraffic(input, cwd) : generateFromHar(resolve(cwd, input.fromHar), input.baseUrl, input.shape)
  const outPath = resolve(cwd, input.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, scenarioConfigModule(generated))
  console.log(`wrote ${outPath} (${generated.observed.totalRequests} requests observed, ${generated.scenario.targets.length} targets)`)
  const omittedBodies = generated.omittedBodies ?? []
  if (omittedBodies.length > 0) {
    console.log(
      `left out ${omittedBodies.length} request ${omittedBodies.length === 1 ? 'body' : 'bodies'} that may contain secrets: ${omittedBodies.join(', ')}; add a test body to those targets by hand if they need one`
    )
  }
}
