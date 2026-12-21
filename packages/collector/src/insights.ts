import {
  analyze,
  rankFindings,
  resolveAdvisorConfig,
  type AdvisorConfigInput,
  type AdvisorContext,
  type AdvisorRouteStats,
  type AnalyzeResult,
  type ResolvedAdvisorConfig
} from '@apiscope/advisor'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import type { SpanStore } from './store-interface'

export const INSIGHTS_RECENT_SPAN_WINDOW = 2000

export function resolveAdvisorConfigFromMeta(meta: unknown): ResolvedAdvisorConfig {
  if (meta !== null && typeof meta === 'object' && 'advisor' in meta) {
    const advisor = (meta as { advisor?: AdvisorConfigInput }).advisor
    return resolveAdvisorConfig(advisor)
  }
  return resolveAdvisorConfig()
}

function mostCommonFramework(spans: RequestSpan[]): string {
  const counts = new Map<string, number>()
  for (const span of spans) counts.set(span.framework, (counts.get(span.framework) ?? 0) + 1)
  let best = 'unknown'
  let bestCount = 0
  for (const [framework, count] of counts) {
    if (count > bestCount) {
      best = framework
      bestCount = count
    }
  }
  return best
}

export async function buildAdvisorContexts(store: SpanStore, config: ResolvedAdvisorConfig): Promise<AdvisorContext[]> {
  const spansByApp = await store.recentSpansByApp(INSIGHTS_RECENT_SPAN_WINDOW)
  const childrenByParent = await store.childSpansByParentIds([...spansByApp.values()].flatMap((spans) => spans.map((span) => span.id)))
  const routeStatsByApp = new Map<string, AdvisorRouteStats[]>()
  for (const { appName, ...stats } of await store.routeStats()) {
    const appStats = routeStatsByApp.get(appName)
    if (appStats === undefined) routeStatsByApp.set(appName, [stats])
    else appStats.push(stats)
  }
  return [...new Set([...spansByApp.keys(), ...routeStatsByApp.keys()])].map((appName) => {
    const spans = spansByApp.get(appName) ?? []
    const childSpans: ChildSpan[] = []
    for (const spanId of new Set(spans.map((span) => span.id))) {
      const children = childrenByParent.get(spanId)
      if (children !== undefined) for (const child of children) childSpans.push(child)
    }
    return { spans, childSpans, routeStats: routeStatsByApp.get(appName) ?? [], apps: [{ name: appName, framework: mostCommonFramework(spans) }], config }
  })
}

export async function computeInsights(store: SpanStore, config: ResolvedAdvisorConfig): Promise<AnalyzeResult & { windowSampleSize: number }> {
  const contexts = await buildAdvisorContexts(store, config)
  if (contexts.length === 0) {
    return { ...analyze({ spans: [], childSpans: [], routeStats: [], apps: [], config }), windowSampleSize: 0 }
  }
  const results = contexts.map((context) => ({ appName: context.apps[0]?.name ?? '', result: analyze(context) }))
  const windowSampleSize = contexts.reduce((total, context) => total + context.spans.length, 0)
  const findings = results.flatMap(({ appName, result }) =>
    result.findings.map((finding) => ({ ...finding, scope: { ...finding.scope, appName } }))
  )
  return {
    findings: rankFindings(findings, windowSampleSize),
    rulesRun: results[0]?.result.rulesRun ?? [],
    insufficientData: results.every(({ result }) => result.insufficientData),
    windowSampleSize
  }
}
