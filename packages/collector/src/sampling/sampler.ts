import type { RequestSpan } from '@apiscope/core'
import { RouteWindows } from './route-windows'

export interface Sampler {
  keep(span: RequestSpan, appName?: string): boolean
}

export function createKeepAllSampler(): Sampler {
  return { keep: () => true }
}

export interface TailSamplerOptions {
  baseProbability: number
  outlierQuantile?: number
  windowSize?: number
  random?: () => number
}

const MIN_SAMPLES_FOR_OUTLIERS = 20

function routeKey(span: RequestSpan): string {
  return span.routePattern === null ? span.method : `${span.method} ${span.routePattern}`
}

function quantileOf(values: number[], quantile: number): number {
  if (values.length === 0) return Number.POSITIVE_INFINITY
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length - 1, Math.floor(quantile * sorted.length))
  return sorted[rank]!
}

export function createTailSampler(options: TailSamplerOptions): Sampler {
  const outlierQuantile = options.outlierQuantile ?? 0.95
  const random = options.random ?? Math.random
  const windows = new RouteWindows({ windowSize: options.windowSize ?? 500 })

  return {
    keep(span, appName = '') {
      const window = windows.windowFor(appName, routeKey(span))
      const isError = span.statusCode >= 500 || span.error !== undefined
      const isOutlier =
        !isError && window.durations.length >= MIN_SAMPLES_FOR_OUTLIERS && span.timing.duration > quantileOf(window.durations, outlierQuantile)
      windows.observe(window, span.timing.duration)
      if (isError || isOutlier) return true
      return random() < options.baseProbability
    }
  }
}
