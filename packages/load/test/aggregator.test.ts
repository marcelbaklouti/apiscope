import { describe, expect, it } from 'vitest'
import { RunAggregator } from '../src/aggregator'
import type { LoadScenario, SampleEntry } from '../src/types'

const scenario: LoadScenario = {
  name: 'agg-test',
  baseUrl: 'http://127.0.0.1:3000',
  targets: [
    { method: 'GET', path: '/a' },
    { method: 'POST', path: '/b', label: 'create-b' }
  ],
  model: { kind: 'open', phases: [{ durationMs: 1000, rps: 50 }, { durationMs: 1000, rps: 150 }] }
}

function samples(latencies: number[], targetIndex: number, statusCode = 200): SampleEntry[] {
  return latencies.map((latencyMs) => ({ latencyMs, statusCode, targetIndex }))
}

describe('RunAggregator', () => {
  it('counts statuses outside the expected set as errors and keeps the breakdown', () => {
    const expectingScenario: LoadScenario = {
      ...scenario,
      targets: [{ method: 'GET', path: '/a' }, { method: 'GET', path: '/missing', expectStatus: [404, '2xx'] }]
    }
    const aggregator = new RunAggregator(expectingScenario, 'run2run2run2run2')
    aggregator.addSamples(samples([10, 10], 0, 200))
    aggregator.addSamples(samples([10], 0, 401))
    aggregator.addSamples(samples([10], 0, 302))
    aggregator.addSamples(samples([10, 10], 1, 404))
    aggregator.addSamples(samples([10], 1, 204))
    aggregator.addSamples(samples([10], 1, 500))
    aggregator.addSamples([{ latencyMs: 5, statusCode: 0, targetIndex: 1, errorMessage: 'ECONNRESET' }])
    const result = aggregator.finish({ aborted: false, degraded: false, durationMs: 1000 })
    expect(result.unexpectedStatusCount).toBe(2)
    expect(result.transportErrorCount).toBe(1)
    expect(result.errorCount).toBe(3)
    expect(result.errorRate).toBeCloseTo(3 / 9)
    expect(result.perTarget[0]).toEqual(expect.objectContaining({ count: 4, errorCount: 1, errorRate: 0.25 }))
    expect(result.perTarget[1]).toEqual(expect.objectContaining({ count: 5, errorCount: 2, errorRate: 0.4 }))
    expect(result.perTarget[1]?.p50).toBeGreaterThan(0)
    expect(result.perTarget[1]?.p99).toBeGreaterThan(0)
  })

  it('never reports a percentile above the slowest request', () => {
    const aggregator = new RunAggregator(scenario, 'run3run3run3run3')
    aggregator.addSamples(samples(Array.from({ length: 500 }, (unused, index) => 20_000 + index / 17), 0))
    const { latency, perTarget } = aggregator.finish({ aborted: false, degraded: false, durationMs: 1000 })
    expect(latency.p999).toBeLessThanOrEqual(latency.max)
    expect(perTarget[0]?.p99).toBeLessThanOrEqual(latency.max)
  })

  it('aggregates latency percentiles, statuses and per-target breakdowns', () => {
    const aggregator = new RunAggregator(scenario, 'run1run1run1run1')
    aggregator.addSamples(samples([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0))
    aggregator.addSamples(samples([200], 1, 500))
    aggregator.addSamples([{ latencyMs: 300, statusCode: 0, targetIndex: 1, errorMessage: 'ECONNREFUSED' }])
    aggregator.addWorkerHealth({ type: 'done', eventLoopLagP99Ms: 4, maxScheduleDeviationMs: 12, attempted: 12 })
    aggregator.addWorkerHealth({ type: 'done', eventLoopLagP99Ms: 9, maxScheduleDeviationMs: 3, attempted: 0 })
    const result = aggregator.finish({ aborted: false, degraded: false, durationMs: 2000 })
    expect(result.totalRequests).toBe(12)
    expect(result.errorCount).toBe(2)
    expect(result.errorRate).toBeCloseTo(2 / 12)
    expect(result.latency.p50).toBeGreaterThanOrEqual(50)
    expect(result.latency.p50).toBeLessThanOrEqual(70)
    expect(result.latency.max).toBeGreaterThanOrEqual(295)
    expect(result.statusDistribution).toEqual({ '200': 10, '500': 1, '0': 1 })
    expect(result.perTarget).toContainEqual(expect.objectContaining({ label: 'GET /a', count: 10 }))
    expect(result.perTarget).toContainEqual(expect.objectContaining({ label: 'create-b', count: 2 }))
    expect(result.targetRps).toBe(100)
    expect(result.achievedRps).toBeCloseTo(6)
    expect(result.workerHealth).toEqual({ eventLoopLagP99Ms: 9, maxScheduleDeviationMs: 12 })
    expect(result.runId).toBe('run1run1run1run1')
    expect(result.generatedTraceIds).toEqual({ count: 0, sample: [] })
  })

  it('reports null targetRps for closed models', () => {
    const aggregator = new RunAggregator(
      { ...scenario, model: { kind: 'closed', concurrency: 5, durationMs: 1000 } },
      'run2run2run2run2'
    )
    const result = aggregator.finish({ aborted: true, degraded: true, durationMs: 1000 })
    expect(result.targetRps).toBeNull()
    expect(result.aborted).toBe(true)
    expect(result.degraded).toBe(true)
    expect(result.totalRequests).toBe(0)
    expect(result.errorRate).toBe(0)
  })
})
