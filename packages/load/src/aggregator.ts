import { build, type Histogram } from 'hdr-histogram-js'
import type { ExpectedStatus, LoadRunResult, LoadScenario, SampleEntry, WorkerDoneMessage } from './types'

const defaultExpectedStatuses: ExpectedStatus[] = ['2xx', '3xx']

export function isExpectedStatus(statusCode: number, expected: ExpectedStatus[] = defaultExpectedStatuses): boolean {
  return expected.some((entry) => (typeof entry === 'number' ? entry === statusCode : `${Math.floor(statusCode / 100)}xx` === entry))
}

const maxRetainedTraceIds = 1000

function createHistogram(): Histogram {
  return build({
    lowestDiscernibleValue: 1,
    highestTrackableValue: 3_600_000_000,
    numberOfSignificantValueDigits: 3
  })
}

function toMicroseconds(latencyMs: number): number {
  return Math.max(1, Math.round(latencyMs * 1000))
}

function toMilliseconds(microseconds: number): number {
  return microseconds / 1000
}

function percentileInMilliseconds(histogram: Pick<Histogram, 'getValueAtPercentile' | 'maxValue'>, percentile: number): number {
  return toMilliseconds(Math.min(histogram.getValueAtPercentile(percentile), histogram.maxValue))
}

export class RunAggregator {
  private readonly histogram = createHistogram()
  private readonly targetHistograms: Histogram[]
  private readonly targetCounts: number[]
  private readonly targetErrorCounts: number[]
  private readonly statusDistribution: Record<string, number> = {}
  private readonly generatedTraceIds: string[] = []
  private generatedTraceIdCount = 0
  private totalRequests = 0
  private transportErrorCount = 0
  private unexpectedStatusCount = 0
  private eventLoopLagP99Ms = 0
  private maxScheduleDeviationMs = 0
  private droppedRequests = 0

  constructor(
    private readonly scenario: LoadScenario,
    private readonly runId: string
  ) {
    this.targetHistograms = scenario.targets.map(() => createHistogram())
    this.targetCounts = scenario.targets.map(() => 0)
    this.targetErrorCounts = scenario.targets.map(() => 0)
  }

  private get errorCount(): number {
    return this.transportErrorCount + this.unexpectedStatusCount
  }

  private classify(entry: SampleEntry): 'ok' | 'transport-error' | 'unexpected-status' {
    if (entry.errorMessage !== undefined || entry.statusCode === 0) return 'transport-error'
    const expectStatus = this.scenario.targets[entry.targetIndex]?.expectStatus
    return isExpectedStatus(entry.statusCode, expectStatus) ? 'ok' : 'unexpected-status'
  }

  addSamples(entries: SampleEntry[]): void {
    for (const entry of entries) {
      this.totalRequests += 1
      const microseconds = toMicroseconds(entry.latencyMs)
      this.histogram.recordValue(microseconds)
      this.targetHistograms[entry.targetIndex]?.recordValue(microseconds)
      const currentCount = this.targetCounts[entry.targetIndex]
      if (currentCount !== undefined) this.targetCounts[entry.targetIndex] = currentCount + 1
      const statusKey = String(entry.statusCode)
      this.statusDistribution[statusKey] = (this.statusDistribution[statusKey] ?? 0) + 1
      const outcome = this.classify(entry)
      if (outcome === 'transport-error') this.transportErrorCount += 1
      if (outcome === 'unexpected-status') this.unexpectedStatusCount += 1
      if (outcome !== 'ok') {
        const currentErrors = this.targetErrorCounts[entry.targetIndex]
        if (currentErrors !== undefined) this.targetErrorCounts[entry.targetIndex] = currentErrors + 1
      }
      if (entry.traceId !== undefined) {
        this.generatedTraceIdCount += 1
        if (this.generatedTraceIds.length < maxRetainedTraceIds) this.generatedTraceIds.push(entry.traceId)
      }
    }
  }

  addWorkerHealth(message: WorkerDoneMessage): void {
    this.eventLoopLagP99Ms = Math.max(this.eventLoopLagP99Ms, message.eventLoopLagP99Ms)
    this.maxScheduleDeviationMs = Math.max(this.maxScheduleDeviationMs, message.maxScheduleDeviationMs)
    this.droppedRequests += message.droppedRequests ?? 0
  }

  receivedAnyResponse(): boolean {
    return this.totalRequests > this.transportErrorCount
  }

  snapshot(): { totalRequests: number; errorCount: number; latencyP95: number } {
    return {
      totalRequests: this.totalRequests,
      errorCount: this.errorCount,
      latencyP95: this.totalRequests === 0 ? 0 : percentileInMilliseconds(this.histogram, 95)
    }
  }

  finish(input: { aborted: boolean; degraded: boolean; durationMs: number }): LoadRunResult {
    const percentile = (value: number): number =>
      this.totalRequests === 0 ? 0 : percentileInMilliseconds(this.histogram, value)
    const targetRps =
      this.scenario.model.kind === 'open'
        ? this.scenario.model.phases.reduce((sum, phase) => sum + phase.rps * phase.durationMs, 0) /
          this.scenario.model.phases.reduce((sum, phase) => sum + phase.durationMs, 0)
        : null
    return {
      name: this.scenario.name,
      runId: this.runId,
      aborted: input.aborted,
      degraded: input.degraded,
      totalRequests: this.totalRequests,
      errorCount: this.errorCount,
      errorRate: this.totalRequests === 0 ? 0 : this.errorCount / this.totalRequests,
      transportErrorCount: this.transportErrorCount,
      unexpectedStatusCount: this.unexpectedStatusCount,
      latency: {
        p50: percentile(50),
        p90: percentile(90),
        p95: percentile(95),
        p99: percentile(99),
        p999: percentile(99.9),
        mean: this.totalRequests === 0 ? 0 : toMilliseconds(this.histogram.mean),
        min: this.totalRequests === 0 ? 0 : toMilliseconds(this.histogram.minNonZeroValue),
        max: this.totalRequests === 0 ? 0 : toMilliseconds(this.histogram.maxValue)
      },
      statusDistribution: this.statusDistribution,
      perTarget: this.scenario.targets.map((target, index) => {
        const count = this.targetCounts[index] ?? 0
        const errorCount = this.targetErrorCounts[index] ?? 0
        const targetHistogram = this.targetHistograms[index]
        const targetPercentile = (value: number): number =>
          count === 0 || targetHistogram === undefined ? 0 : percentileInMilliseconds(targetHistogram, value)
        return {
          label: target.label ?? `${target.method} ${target.path}`,
          count,
          errorCount,
          errorRate: count === 0 ? 0 : errorCount / count,
          p50: targetPercentile(50),
          p95: targetPercentile(95),
          p99: targetPercentile(99)
        }
      }),
      targetRps,
      achievedRps: input.durationMs === 0 ? 0 : this.totalRequests / (input.durationMs / 1000),
      droppedRequests: this.droppedRequests,
      durationMs: input.durationMs,
      workerHealth: {
        eventLoopLagP99Ms: this.eventLoopLagP99Ms,
        maxScheduleDeviationMs: this.maxScheduleDeviationMs
      },
      generatedTraceIds: { count: this.generatedTraceIdCount, sample: this.generatedTraceIds }
    }
  }
}
