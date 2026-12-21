import { describe, expect, it } from 'vitest'
import { evaluateAssertions } from '../src/assertions'
import { assertAllowedTarget } from '../src/safety'
import type { LoadRunResult } from '../src/types'

describe('assertAllowedTarget', () => {
  it('allows localhost variants', () => {
    expect(() => assertAllowedTarget('http://localhost:3000')).not.toThrow()
    expect(() => assertAllowedTarget('http://127.0.0.1:8080/api')).not.toThrow()
    expect(() => assertAllowedTarget('http://[::1]:3000')).not.toThrow()
  })

  it('rejects remote hosts without allowlist entry', () => {
    expect(() => assertAllowedTarget('https://api.example.com')).toThrow(/api\.example\.com/)
  })

  it('allows allowlisted remote hosts', () => {
    expect(() => assertAllowedTarget('https://staging.example.com', ['staging.example.com'])).not.toThrow()
  })

  it('rejects invalid urls', () => {
    expect(() => assertAllowedTarget('not a url')).toThrow()
  })
})

function result(overrides: Partial<LoadRunResult>): LoadRunResult {
  return {
    name: 'run',
    runId: 'run0run0run0run0',
    aborted: false,
    degraded: false,
    totalRequests: 1000,
    errorCount: 5,
    errorRate: 0.005,
    transportErrorCount: 0,
    unexpectedStatusCount: 5,
    latency: { p50: 12, p90: 30, p95: 40, p99: 90, p999: 200, mean: 15, min: 2, max: 250 },
    statusDistribution: { '200': 995, '500': 5 },
    perTarget: [{ label: 'GET /x', count: 1000, errorCount: 5, errorRate: 0.005, p50: 12, p95: 40, p99: 90 }],
    targetRps: 100,
    achievedRps: 98.5,
    durationMs: 10000,
    workerHealth: { eventLoopLagP99Ms: 3, maxScheduleDeviationMs: 6 },
    generatedTraceIds: { count: 0, sample: [] },
    ...overrides
  }
}

describe('evaluateAssertions', () => {
  it('evaluates per-target assertions by label', () => {
    const withTargets = {
      ...result({}),
      perTarget: [
        { label: 'GET /fast', count: 10, errorCount: 0, errorRate: 0, p50: 5, p95: 8, p99: 9 },
        { label: 'create-order', count: 10, errorCount: 2, errorRate: 0.2, p50: 50, p95: 120, p99: 200 }
      ]
    }
    const outcomes = evaluateAssertions(withTargets, {
      targets: { 'GET /fast': { p95MaxMs: 10 }, 'create-order': { p95MaxMs: 100, errorRateMax: 0.05 }, 'GET /absent': { p95MaxMs: 1 } }
    })
    expect(outcomes).toEqual([
      { name: 'GET /fast p95MaxMs', limit: 10, actual: 8, passed: true },
      { name: 'create-order p95MaxMs', limit: 100, actual: 120, passed: false },
      { name: 'create-order errorRateMax', limit: 0.05, actual: 0.2, passed: false },
      { name: 'GET /absent requests', limit: 1, actual: 0, passed: false }
    ])
  })


  it('passes and fails per threshold', () => {
    const outcomes = evaluateAssertions(result({}), {
      p95MaxMs: 50,
      p99MaxMs: 80,
      errorRateMax: 0.01,
      achievedRpsMin: 99
    })
    expect(outcomes).toEqual([
      { name: 'p95MaxMs', limit: 50, actual: 40, passed: true },
      { name: 'p99MaxMs', limit: 80, actual: 90, passed: false },
      { name: 'errorRateMax', limit: 0.01, actual: 0.005, passed: true },
      { name: 'achievedRpsMin', limit: 99, actual: 98.5, passed: false }
    ])
  })

  it('returns an empty list without assertions', () => {
    expect(evaluateAssertions(result({}), {})).toEqual([])
  })

  it('fails any budget when requests were never sent', () => {
    const saturated = result({ droppedRequests: 40 })
    expect(evaluateAssertions(saturated, { p95MaxMs: 100 })).toEqual([
      { name: 'p95MaxMs', limit: 100, actual: 40, passed: true },
      { name: 'droppedRequests', limit: 0, actual: 40, passed: false }
    ])
    expect(evaluateAssertions(saturated, {})).toEqual([])
    expect(evaluateAssertions(result({ droppedRequests: 0 }), { p95MaxMs: 100 })).toHaveLength(1)
  })
})

describe('droppedRequestsMax', () => {
  it('tolerates the configured number of unsent requests and no more', () => {
    expect(evaluateAssertions(result({ droppedRequests: 40 }), { droppedRequestsMax: 50 })).toEqual([{ name: 'droppedRequests', limit: 50, actual: 40, passed: true }])
    expect(evaluateAssertions(result({ droppedRequests: 60 }), { droppedRequestsMax: 50 })).toEqual([{ name: 'droppedRequests', limit: 50, actual: 60, passed: false }])
  })
})
