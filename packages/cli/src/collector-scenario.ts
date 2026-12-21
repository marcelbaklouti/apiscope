import { toCollectorScheme } from '@apiscope/core'
import type { GeneratedScenario } from '@apiscope/load'
import { z } from 'zod'
import { formatIssuePath, type ApiscopeConfig } from './config'

const methodToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const wildcardHosts = new Set(['', '0.0.0.0', '::', '[::]'])
const keptHeaderNames = new Set(['content-type', 'accept'])

const budgetSchema = z.strictObject({
  p50MaxMs: z.number().nonnegative().optional(),
  p95MaxMs: z.number().nonnegative().optional(),
  p99MaxMs: z.number().nonnegative().optional(),
  errorRateMax: z.number().min(0).max(1).optional()
})

const generatedScenarioSchema = z.strictObject({
  scenario: z.strictObject({
    name: z.string().min(1),
    baseUrl: z.string(),
    targets: z.array(
      z.strictObject({
        method: z.string(),
        path: z.string(),
        label: z.string().optional(),
        weight: z.number().positive().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        body: z.string().optional()
      })
    ),
    model: z.strictObject({
      kind: z.literal('open'),
      phases: z.array(z.strictObject({ durationMs: z.number().positive(), rps: z.number().nonnegative() })).min(1)
    }),
    workers: z.number().int().positive().optional()
  }),
  assertions: budgetSchema.extend({
    targets: z.record(z.string(), budgetSchema).optional(),
    perRoute: z.array(z.strictObject({ pattern: z.string(), method: z.string(), maxP95Ms: z.number() })).optional()
  }),
  observed: z.strictObject({ totalRequests: z.number(), windowMs: z.number(), averageRps: z.number(), peakRps: z.number() }),
  omittedBodies: z.array(z.string()).optional()
})

type AnsweredScenario = z.infer<typeof generatedScenarioSchema>
type AnsweredTarget = AnsweredScenario['scenario']['targets'][number]
type AnsweredBudget = z.infer<typeof budgetSchema>

function isSendable(target: AnsweredTarget): boolean {
  return methodToken.test(target.method) && target.path.startsWith('/')
}

function rebuildTarget(target: AnsweredTarget): GeneratedScenario['scenario']['targets'][number] {
  const headers = Object.fromEntries(Object.entries(target.headers ?? {}).filter(([name]) => keptHeaderNames.has(name.toLowerCase())))
  return {
    method: target.method,
    path: target.path,
    ...(target.label === undefined ? {} : { label: target.label }),
    ...(target.weight === undefined ? {} : { weight: target.weight }),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(target.body === undefined ? {} : { body: target.body })
  }
}

function rebuildBudget(budget: AnsweredBudget) {
  return {
    ...(budget.p50MaxMs === undefined ? {} : { p50MaxMs: budget.p50MaxMs }),
    ...(budget.p95MaxMs === undefined ? {} : { p95MaxMs: budget.p95MaxMs }),
    ...(budget.p99MaxMs === undefined ? {} : { p99MaxMs: budget.p99MaxMs }),
    ...(budget.errorRateMax === undefined ? {} : { errorRateMax: budget.errorRateMax })
  }
}

export function rebuildGeneratedScenario(answer: unknown, baseUrl: string, source: string): GeneratedScenario {
  const parsed = generatedScenarioSchema.safeParse(answer)
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${formatIssuePath(issue.path as Array<string | number>)}: ${issue.message}`)
      .join('; ')
    throw new Error(`the service at ${source} did not answer with a valid scenario, so nothing was written (${details}); check that it is your apiscope collector`)
  }
  const { scenario, assertions, observed, omittedBodies } = parsed.data
  const targets = scenario.targets.filter(isSendable).map(rebuildTarget)
  const labels = new Set(targets.map((target) => target.label))
  return {
    scenario: {
      name: scenario.name,
      baseUrl,
      targets,
      model: { kind: 'open', phases: scenario.model.phases.map(({ durationMs, rps }) => ({ durationMs, rps })) },
      ...(scenario.workers === undefined ? {} : { workers: scenario.workers })
    },
    assertions: {
      ...rebuildBudget(assertions),
      ...(assertions.targets === undefined
        ? {}
        : {
            targets: Object.fromEntries(
              Object.entries(assertions.targets)
                .filter(([label]) => labels.has(label))
                .map(([label, budget]) => [label, rebuildBudget(budget)])
            )
          }),
      perRoute: []
    },
    observed,
    ...(omittedBodies === undefined ? {} : { omittedBodies })
  }
}

export function collectorHttpUrl(config: ApiscopeConfig): string {
  const fromEnvironment = process.env.APISCOPE_COLLECTOR_URL
  if (fromEnvironment !== undefined && fromEnvironment !== '') {
    return toCollectorScheme(fromEnvironment, 'http').replace(/\/+$/, '').replace(/\/ws\/ingest$/, '')
  }
  const configuredHost = config.collector?.host ?? '127.0.0.1'
  const reachableHost = wildcardHosts.has(configuredHost) ? '127.0.0.1' : configuredHost
  const urlHost = reachableHost.includes(':') && !reachableHost.startsWith('[') ? `[${reachableHost}]` : reachableHost
  const scheme = config.production?.tls === undefined ? 'http' : 'https'
  return `${scheme}://${urlHost}:${config.collector?.port ?? 4620}`
}
