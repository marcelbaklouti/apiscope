import { randomUUID } from 'node:crypto'
import { runLoadTest } from '@apiscope/load'
import type { LiveTransport } from './live/live-transport'
import type { ValidatedLoadRunRequest } from './load-run-request'
import type { SpanStore } from './store-interface'

export class LoadRunBusyError extends Error {
  constructor(readonly activeRunId: string) {
    super(`load run ${activeRunId} is still in progress; wait for it to finish`)
  }
}

export interface LoadRunCoordinator {
  start(request: ValidatedLoadRunRequest): { runId: string }
  activeRunId(): string | null
}

export function createLoadRunCoordinator(store: SpanStore, hub: LiveTransport): LoadRunCoordinator {
  let activeRunId: string | null = null
  return {
    activeRunId: () => activeRunId,
    start(request) {
      if (activeRunId !== null) throw new LoadRunBusyError(activeRunId)
      const runId = randomUUID()
      const startedAt = Date.now()
      activeRunId = runId
      const persistedScenario = { ...request.scenario }
      delete persistedScenario.allowRemoteHosts
      void runLoadTest(request.scenario, {
        onProgress: (snapshot) => hub.publish({ type: 'load-progress', runId, name: request.scenario.name, snapshot })
      })
        .then(async (result) => {
          await store.insertLoadRun({
            id: runId,
            name: request.scenario.name,
            startedAt,
            scenarioJson: JSON.stringify({ scenario: persistedScenario, assertions: request.assertions ?? null }),
            resultJson: JSON.stringify(result)
          })
          activeRunId = null
          hub.publish({ type: 'load-finished', runId, ok: !result.aborted })
        })
        .catch(() => {
          activeRunId = null
          hub.publish({ type: 'load-finished', runId, ok: false })
        })
      return { runId }
    }
  }
}
