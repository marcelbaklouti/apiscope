import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LoadScenario } from '@apiscope/load'
import { LiveHub } from '../src/live-hub'
import type { LiveEvent } from '../src/live-events'
import { createInProcessSharedState } from '../src/live/shared-state'
import { LoadRunRejectedError, resolveLoadRunPolicy, validateLoadRunRequest } from '../src/load-run-request'
import { createLoadRunCoordinator, LoadRunBusyError } from '../src/load-runs'
import type { SpanStore } from '../src/store-interface'

const settleRuns: Array<(result: unknown) => void> = []

vi.mock('@apiscope/load', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@apiscope/load')>()),
  runLoadTest: () => new Promise((resolve) => settleRuns.push(resolve))
}))

const scenario: LoadScenario = {
  name: 'stuck',
  baseUrl: 'http://127.0.0.1:9',
  targets: [{ method: 'GET', path: '/' }],
  model: { kind: 'open', phases: [{ durationMs: 1000, rps: 1 }] }
}

function requestWithPhases(phases: Array<{ durationMs: number; rps: number }>): unknown {
  return { scenario: { ...scenario, model: { kind: 'open', phases } } }
}

afterEach(() => {
  vi.useRealTimers()
  settleRuns.length = 0
})

describe('load run deadline', () => {
  it('ends a run that never settles and lets the next one start', async () => {
    vi.useFakeTimers()
    const events: LiveEvent[] = []
    const hub = new LiveHub()
    hub.subscribe((event) => events.push(event))
    const store = { insertLoadRun: async () => {} } as unknown as SpanStore
    const coordinator = createLoadRunCoordinator(store, hub, createInProcessSharedState())
    const { runId } = await coordinator.start({ scenario })
    await expect(coordinator.start({ scenario })).rejects.toBeInstanceOf(LoadRunBusyError)
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(events).toEqual([{ type: 'load-finished', runId, ok: false }])
    const next = await coordinator.start({ scenario })
    settleRuns[0]?.({ aborted: false })
    await vi.advanceTimersByTimeAsync(10)
    expect(coordinator.activeRunId()).toBe(next.runId)
    await coordinator.close()
  })
})

describe('load run request rates', () => {
  const policy = resolveLoadRunPolicy(undefined)

  it('refuses a rate that cannot send one request in its phase', () => {
    const stalled = requestWithPhases(Array.from({ length: 50 }, () => ({ durationMs: 1, rps: 0.000001 })))
    expect(() => validateLoadRunRequest(stalled, policy)).toThrow(LoadRunRejectedError)
    expect(() => validateLoadRunRequest(stalled, policy)).toThrow(/scenario\.model\.phases\[0\]\.rps: must be at least 1 /)
    expect(() => validateLoadRunRequest(requestWithPhases([{ durationMs: 10_000, rps: 0.05 }]), policy)).toThrow(/must be at least 0\.1 /)
  })

  it('accepts slow rates with a long enough phase and short phases at one request per second', () => {
    expect(() => validateLoadRunRequest(requestWithPhases([{ durationMs: 10_000, rps: 0.1 }, { durationMs: 100, rps: 1 }]), policy)).not.toThrow()
  })
})
