import { randomUUID } from 'node:crypto'
import { maxRunDurationMs, runLoadTest, type LoadScenario } from '@apiscope/load'
import type { LiveTransport } from './live/live-transport'
import type { SharedState } from './live/shared-state'
import type { ValidatedLoadRunRequest } from './load-run-request'
import type { SpanStore } from './store-interface'

export class LoadRunBusyError extends Error {
  constructor(readonly activeRunId: string) {
    super(`load run ${activeRunId} is still in progress; wait for it to finish`)
  }
}

export interface LoadRunCoordinator {
  start(request: ValidatedLoadRunRequest): Promise<{ runId: string }>
  activeRunId(): string | null
  close(): Promise<void>
}

export interface LoadRunCoordinatorOptions {
  lockTtlMs?: number
  runDeadlineMs?: (scenario: LoadScenario) => number
}

const loadRunLockKey = 'load-run:active'
const defaultLockTtlMs = 30_000
const renewalsPerTtl = 3
const deadlineMarginMs = 10_000

function defaultRunDeadlineMs(scenario: LoadScenario): number {
  return (scenario.warmupMs ?? 0) + maxRunDurationMs(scenario) + deadlineMarginMs
}

async function succeedsBeforeDeadline(run: Promise<boolean>, deadlineMs: number): Promise<boolean> {
  let deadlineTimer: NodeJS.Timeout | undefined
  const deadline = new Promise<boolean>((resolve) => {
    deadlineTimer = setTimeout(() => resolve(false), deadlineMs)
    deadlineTimer.unref()
  })
  try {
    return await Promise.race([run, deadline])
  } finally {
    clearTimeout(deadlineTimer)
  }
}

export function createLoadRunCoordinator(
  store: SpanStore,
  hub: LiveTransport,
  sharedState: SharedState,
  options: LoadRunCoordinatorOptions = {}
): LoadRunCoordinator {
  const runDeadlineMs = options.runDeadlineMs ?? defaultRunDeadlineMs
  const lockTtlMs = options.lockTtlMs ?? defaultLockTtlMs
  let activeRunId: string | null = null
  let releaseActiveLock: () => Promise<void> = async () => {}

  async function holdLock(runId: string): Promise<void> {
    const attempt = await sharedState.acquireLock(loadRunLockKey, runId, lockTtlMs)
    if (!attempt.acquired) throw new LoadRunBusyError(attempt.holder)
    const renew = async (): Promise<void> => {
      if (await sharedState.renewLock(loadRunLockKey, runId, lockTtlMs)) return
      if (activeRunId !== runId) return
      await sharedState.acquireLock(loadRunLockKey, runId, lockTtlMs)
      if (activeRunId !== runId) await sharedState.releaseLock(loadRunLockKey, runId)
    }
    const renewalTimer = setInterval(() => void renew().catch(() => {}), lockTtlMs / renewalsPerTtl)
    renewalTimer.unref()
    releaseActiveLock = async () => {
      clearInterval(renewalTimer)
      await sharedState.releaseLock(loadRunLockKey, runId).catch(() => {})
    }
  }

  async function finishRun(runId: string, ok: boolean): Promise<void> {
    activeRunId = null
    await releaseActiveLock()
    hub.publish({ type: 'load-finished', runId, ok })
  }

  return {
    activeRunId: () => activeRunId,
    close: () => releaseActiveLock(),
    async start(request) {
      if (activeRunId !== null) throw new LoadRunBusyError(activeRunId)
      const runId = randomUUID()
      const startedAt = Date.now()
      activeRunId = runId
      try {
        await holdLock(runId)
      } catch (error) {
        activeRunId = null
        throw error
      }
      const persistedScenario = { ...request.scenario }
      delete persistedScenario.allowRemoteHosts
      const run = runLoadTest(request.scenario, {
        onProgress: (snapshot) => {
          if (activeRunId === runId) hub.publish({ type: 'load-progress', runId, name: request.scenario.name, snapshot })
        }
      })
        .then(async (result) => {
          await store.insertLoadRun({
            id: runId,
            name: request.scenario.name,
            startedAt,
            scenarioJson: JSON.stringify({ scenario: persistedScenario, assertions: request.assertions ?? null }),
            resultJson: JSON.stringify(result)
          })
          return !result.aborted
        })
        .catch(() => false)
      void succeedsBeforeDeadline(run, runDeadlineMs(request.scenario)).then((ok) => finishRun(runId, ok))
      return { runId }
    }
  }
}
