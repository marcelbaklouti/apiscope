import type { LoadScenario } from './types'

export const DEFAULT_DRAIN_GRACE_MS = 30_000
const WORKER_SHUTDOWN_MARGIN_MS = 10_000

export function scenarioDurationMs(scenario: LoadScenario): number {
  return scenario.model.kind === 'open'
    ? scenario.model.phases.reduce((total, phase) => total + phase.durationMs, 0)
    : scenario.model.durationMs
}

export function maxRunDurationMs(scenario: LoadScenario): number {
  return scenarioDurationMs(scenario) + DEFAULT_DRAIN_GRACE_MS + WORKER_SHUTDOWN_MARGIN_MS
}
