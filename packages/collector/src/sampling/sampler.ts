import type { RequestSpan } from '@apiscope/core'
import { RouteWindows, type RouteWindow } from './route-windows'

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
const MAX_UNMATCHED_PATHS_PER_APP = 200
const MAX_UNMATCHED_PATHS = 2000

function pathWithoutQuery(span: RequestSpan): string {
  return span.actualPath.split('?')[0] ?? ''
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
  const windowSize = options.windowSize ?? 500
  const windows = new RouteWindows({ windowSize })
  const unmatchedPathWindows = new RouteWindows({ windowSize, maxWindowsPerApp: MAX_UNMATCHED_PATHS_PER_APP, maxWindows: MAX_UNMATCHED_PATHS })

  function windowsFor(span: RequestSpan, appName: string): RouteWindow[] {
    if (span.routePattern !== null) return [windows.windowFor(appName, `${span.method} ${span.routePattern}`)]
    return [unmatchedPathWindows.windowFor(appName, `${span.method} ${pathWithoutQuery(span)}`), windows.windowFor(appName, span.method)]
  }

  return {
    keep(span, appName = '') {
      const candidates = windowsFor(span, appName)
      const comparable = candidates.find((candidate) => candidate.durations.length >= MIN_SAMPLES_FOR_OUTLIERS)
      const isError = span.statusCode >= 500 || span.error !== undefined
      const isOutlier =
        !isError && comparable !== undefined && span.timing.duration > quantileOf(comparable.durations, outlierQuantile)
      for (const candidate of candidates) windows.observe(candidate, span.timing.duration)
      if (isError || isOutlier) return true
      return random() < options.baseProbability
    }
  }
}
