import { describe, expect, it } from 'vitest'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { analyze } from '../src/analyze'
import { context, dbChild, fetchChild, routeStat, span } from './fixtures'

const largeJson = { headers: { 'content-type': 'application/json', 'content-length': '200000' }, truncated: false, redactedHeaders: [] }

function mixedTraffic() {
  const spans: RequestSpan[] = []
  const childSpans: ChildSpan[] = []
  const patterns: Array<string | null> = ['/api/report', null, '/api/orders', '/null', '/api/list']
  for (let index = 0; index < 200; index += 1) {
    const routePattern = patterns[index % patterns.length] ?? null
    spans.push(
      span({
        id: `request-${index}`,
        traceId: `trace-${index}`,
        method: index % 7 === 0 ? 'POST' : 'GET',
        routePattern,
        actualPath: `/path/${index % 4}`,
        statusCode: index % 11 === 0 ? 404 : index % 13 === 0 ? 500 : 200,
        framework: index % 3 === 0 ? 'hono' : 'express',
        timing: { start: index, ttfb: 1, duration: 100 + ((index * 37) % 900) },
        response: largeJson
      })
    )
  }
  for (let round = 0; round < 4; round += 1) {
    for (let index = 199; index >= 0; index -= 2) {
      const parentSpanId = `request-${index}`
      childSpans.push(dbChild(parentSpanId, { id: `db-${round}-${index}`, traceId: 't', statement: `SELECT * FROM t WHERE id = ${round}`, timing: { start: round, ttfb: null, duration: index % 5 === 4 ? 800 : 5 + index } }))
      childSpans.push(fetchChild(parentSpanId, { id: `fetch-${round}-${index}`, traceId: 't', timing: { start: round * 1000, ttfb: 5, duration: 30 + round * index } }))
    }
  }
  childSpans.push(dbChild('unknown-parent', { id: 'orphan', traceId: 't' }))
  const routeStats = [
    routeStat({ routePattern: '/api/report', p50: 40, p95: 700, p99: 900 }),
    routeStat({ routePattern: null, p50: 10, p95: 1200, p99: 1400, errorCount: 9 }),
    routeStat({ routePattern: 'null', p50: 10, p95: 800, p99: 900 }),
    routeStat({ routePattern: '/null', method: 'POST', p50: 10, p95: 600, p99: 900 }),
    routeStat({ routePattern: '/only-in-stats', count: 400, errorCount: 80, p50: 10, p95: 5000, p99: 9000 })
  ]
  return context({ spans, childSpans, routeStats })
}

describe('findings for ordinary traffic', () => {
  it('stay identical for null patterns, stats-only routes and interleaved parents', () => {
    expect(analyze(mixedTraffic())).toMatchSnapshot()
  })
})
