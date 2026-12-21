import { describe, expect, it } from 'vitest'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { analyze } from '../src/analyze'
import { context, dbChild, routeStat, span } from './fixtures'

const budgetMs = 5000

function elapsedMs(work: () => void): number {
  const startedAt = performance.now()
  work()
  return performance.now() - startedAt
}

describe('advisor cost', () => {
  it('grows linearly with the number of child spans of one parent', { timeout: 30000 }, () => {
    const parent = span({ id: 'parent' })
    const childSpans: ChildSpan[] = Array.from({ length: 60_000 }, (_unused, index) => dbChild('parent', { id: `c${index}`, traceId: 't' }))
    expect(elapsedMs(() => analyze(context({ spans: [parent], childSpans })))).toBeLessThan(budgetMs)
  })

  it('does not rescan the span window for every stored route', { timeout: 30000 }, () => {
    const spans: RequestSpan[] = Array.from({ length: 2000 }, (_unused, index) => span({ id: `s${index}`, routePattern: `/window/${index}` }))
    const routeStats = Array.from({ length: 400_000 }, (_unused, index) =>
      routeStat({ routePattern: `/route/${index}`, p50: 10, p95: 900, p99: 1000, count: 100, errorCount: 50 })
    )
    const advisorContext = context({ spans, routeStats })
    let findingCount = 0
    expect(elapsedMs(() => (findingCount = analyze(advisorContext).findings.length))).toBeLessThan(budgetMs)
    expect(findingCount).toBeGreaterThan(0)
    expect(findingCount).toBeLessThanOrEqual(10_000)
  })

  it('keeps the most severe findings when a rule reports more than the limit', () => {
    const routeStats = [
      ...Array.from({ length: 3000 }, (_unused, index) => routeStat({ routePattern: `/warning/${index}`, p95: 600, count: 1000 })),
      routeStat({ routePattern: '/critical', p95: 5000, count: 20 })
    ]
    const findings = analyze(context({ spans: [span()], routeStats })).findings.filter((finding) => finding.ruleId === 'slow-route')
    expect(findings).toHaveLength(1000)
    expect(findings.some((finding) => finding.scope.routePattern === '/critical')).toBe(true)
  })
})
