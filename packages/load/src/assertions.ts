import type { AssertionOutcome, LoadAssertions, LoadRunResult, TargetAssertions, TargetResult } from './types'

type GlobalUpperBound = 'p50MaxMs' | 'p95MaxMs' | 'p99MaxMs' | 'errorRateMax'

function targetOutcomes(label: string, target: TargetResult | undefined, assertions: TargetAssertions): AssertionOutcome[] {
  if (target === undefined || target.count === 0) {
    return [{ name: `${label} requests`, limit: 1, actual: 0, passed: false }]
  }
  const upperBounds: Array<[keyof TargetAssertions, number]> = [
    ['p50MaxMs', target.p50],
    ['p95MaxMs', target.p95],
    ['p99MaxMs', target.p99],
    ['errorRateMax', target.errorRate]
  ]
  const outcomes: AssertionOutcome[] = []
  for (const [name, actual] of upperBounds) {
    const limit = assertions[name]
    if (limit === undefined) continue
    outcomes.push({ name: `${label} ${name}`, limit, actual, passed: actual <= limit })
  }
  return outcomes
}

export function evaluateAssertions(result: LoadRunResult, assertions: LoadAssertions): AssertionOutcome[] {
  const outcomes: AssertionOutcome[] = []
  const upperBounds: Array<[GlobalUpperBound, number]> = [
    ['p50MaxMs', result.latency.p50],
    ['p95MaxMs', result.latency.p95],
    ['p99MaxMs', result.latency.p99],
    ['errorRateMax', result.errorRate]
  ]
  for (const [name, actual] of upperBounds) {
    const limit = assertions[name]
    if (limit === undefined) continue
    outcomes.push({ name, limit, actual, passed: actual <= limit })
  }
  const minRps = assertions.achievedRpsMin
  if (minRps !== undefined) {
    outcomes.push({ name: 'achievedRpsMin', limit: minRps, actual: result.achievedRps, passed: result.achievedRps >= minRps })
  }
  for (const [label, targetAssertions] of Object.entries(assertions.targets ?? {})) {
    const target = result.perTarget.find((entry) => entry.label === label)
    outcomes.push(...targetOutcomes(label, target, targetAssertions))
  }
  const droppedRequests = result.droppedRequests ?? 0
  const droppedLimit = assertions.droppedRequestsMax ?? 0
  if (assertions.droppedRequestsMax !== undefined || (outcomes.length > 0 && droppedRequests > 0)) {
    outcomes.push({ name: 'droppedRequests', limit: droppedLimit, actual: droppedRequests, passed: droppedRequests <= droppedLimit })
  }
  return outcomes
}
