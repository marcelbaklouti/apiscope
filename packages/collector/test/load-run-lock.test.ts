import { afterEach, describe, expect, it, vi } from 'vitest'
import { runLoadTest, type LoadRunResult } from '@apiscope/load'
import { InProcessLiveTransport } from '../src/live-hub'
import { createInProcessSharedState } from '../src/live/shared-state'
import type { ValidatedLoadRunRequest } from '../src/load-run-request'
import { createLoadRunCoordinator, LoadRunBusyError } from '../src/load-runs'
import { SqliteSpanStore } from '../src/store'

vi.mock('@apiscope/load', async (importOriginal) => ({ ...(await importOriginal<typeof import('@apiscope/load')>()), runLoadTest: vi.fn() }))

const request = {
  scenario: { name: 'smoke', baseUrl: 'http://127.0.0.1:1', targets: [{ method: 'GET', path: '/' }], model: { kind: 'closed', concurrency: 1, durationMs: 1 } }
} as unknown as ValidatedLoadRunRequest

afterEach(() => {
  vi.mocked(runLoadTest).mockReset()
})

function pendingRun(): { finish: () => void; fail: () => void } {
  let settle: { resolve: (result: LoadRunResult) => void; reject: (error: Error) => void } | undefined
  vi.mocked(runLoadTest).mockImplementationOnce(() => new Promise((resolve, reject) => (settle = { resolve, reject })))
  return {
    finish: () => settle?.resolve({ aborted: false } as unknown as LoadRunResult),
    fail: () => settle?.reject(new Error('worker crashed'))
  }
}

function replicas(lockTtlMs = 30_000) {
  const sharedState = createInProcessSharedState()
  const store = new SqliteSpanStore(':memory:')
  const create = () => createLoadRunCoordinator(store, new InProcessLiveTransport(), sharedState, { lockTtlMs })
  return { first: create(), second: create(), sharedState }
}

describe('deployment-wide load run lock', () => {
  it('allows one run across replicas and names the active run', async () => {
    const { first, second } = replicas()
    const run = pendingRun()
    const { runId } = await first.start(request)
    await expect(second.start(request)).rejects.toMatchObject({ activeRunId: runId })
    await expect(second.start(request)).rejects.toBeInstanceOf(LoadRunBusyError)
    expect(second.activeRunId()).toBeNull()
    run.finish()
    pendingRun()
    await vi.waitFor(async () => expect((await second.start(request)).runId).not.toBe(runId))
    await second.close()
  })

  it('releases the lock when the run fails', async () => {
    const { first, second } = replicas()
    const run = pendingRun()
    await first.start(request)
    run.fail()
    pendingRun()
    await vi.waitFor(() => second.start(request))
    await second.close()
  })

  it('renews the lock while the run lasts longer than the lock time', async () => {
    const { first, second } = replicas(600)
    pendingRun()
    await first.start(request)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await expect(second.start(request)).rejects.toBeInstanceOf(LoadRunBusyError)
    await first.close()
  })

  it('admits only one of two simultaneous starts on the same replica', async () => {
    const { first } = replicas()
    pendingRun()
    const outcomes = await Promise.allSettled([first.start(request), first.start(request)])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected'])
    await first.close()
  })
})
