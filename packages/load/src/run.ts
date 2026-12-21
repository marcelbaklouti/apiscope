import { Worker } from 'node:worker_threads'
import { newTraceId } from '@apiscope/core'
import { RunAggregator } from './aggregator'
import { maxRunDurationMs } from './run-limits'
import { assertAllowedTarget } from './safety'
import { runWorkerLoop } from './worker-loop'
import type { LoadRunResult, LoadScenario, WorkerLimits, WorkerMessage } from './types'

const FINISHED_WORKER_LINGER_MS = 5000

export interface RunCallbacks {
  onProgress?(snapshot: { totalRequests: number; errorCount: number; latencyP95: number }): void
}

function handleMessage(
  message: WorkerMessage,
  aggregator: RunAggregator,
  callbacks: RunCallbacks,
  state: { fatal: string | null; lastWindowAllErrors: boolean }
): void {
  if (message.type === 'samples') {
    aggregator.addSamples(message.entries)
    if (message.stoppedAtDeadline !== true) {
      state.lastWindowAllErrors = message.entries.length > 0 && message.entries.every((entry) => entry.statusCode === 0)
    }
    callbacks.onProgress?.(aggregator.snapshot())
    return
  }
  if (message.type === 'done') {
    aggregator.addWorkerHealth(message)
    if (message.stoppedAtDeadline === true && !aggregator.receivedAnyResponse()) state.lastWindowAllErrors = true
    return
  }
  state.fatal = message.message
}

export async function runLoadTestInProcess(
  scenario: LoadScenario,
  callbacks: RunCallbacks = {},
  limits: WorkerLimits = {}
): Promise<LoadRunResult> {
  assertAllowedTarget(scenario.baseUrl, scenario.allowRemoteHosts)
  const runId = newTraceId().slice(0, 16)
  const aggregator = new RunAggregator(scenario, runId)
  const state = { fatal: null as string | null, lastWindowAllErrors: false }
  const startedAt = performance.now()
  await runWorkerLoop({ ...limits, scenario, workerIndex: 0, workerCount: 1, runId }, (message) =>
    handleMessage(message, aggregator, callbacks, state)
  )
  return aggregator.finish({
    aborted: state.fatal !== null || state.lastWindowAllErrors,
    degraded: false,
    durationMs: performance.now() - startedAt
  })
}

export async function runLoadTest(scenario: LoadScenario, callbacks: RunCallbacks = {}): Promise<LoadRunResult> {
  assertAllowedTarget(scenario.baseUrl, scenario.allowRemoteHosts)
  const workerCount = Math.max(1, scenario.workers ?? 1)
  const runId = newTraceId().slice(0, 16)
  const aggregator = new RunAggregator(scenario, runId)
  const state = { fatal: null as string | null, lastWindowAllErrors: false }
  const startedAt = performance.now()
  let degraded = false
  let stopped = false
  const liveWorkers = new Set<Worker>()

  const spawnWorker = (workerIndex: number, allowRestart: boolean): Promise<void> =>
    new Promise((resolve) => {
      const worker = new Worker(new URL('./worker.js', import.meta.url), {
        workerData: { scenario, workerIndex, workerCount, runId }
      })
      let restarting = false
      let lingerTimer: NodeJS.Timeout | undefined
      liveWorkers.add(worker)
      worker.on('message', (message: WorkerMessage) => {
        handleMessage(message, aggregator, callbacks, state)
        if (message.type === 'done') lingerTimer = setTimeout(() => void worker.terminate(), FINISHED_WORKER_LINGER_MS)
      })
      worker.on('error', () => {
        degraded = true
        if (!allowRestart || stopped) return
        restarting = true
        void spawnWorker(workerIndex, false).then(resolve)
      })
      worker.on('exit', () => {
        clearTimeout(lingerTimer)
        liveWorkers.delete(worker)
        if (!restarting) resolve()
      })
    })

  const stopAllWorkers = (): void => {
    stopped = true
    degraded = true
    if (!aggregator.receivedAnyResponse()) state.lastWindowAllErrors = true
    for (const worker of liveWorkers) void worker.terminate()
  }
  const watchdog = scenario.hooksModule === undefined ? setTimeout(stopAllWorkers, maxRunDurationMs(scenario)) : undefined
  try {
    await Promise.all(Array.from({ length: workerCount }, (unused, index) => spawnWorker(index, true)))
  } finally {
    clearTimeout(watchdog)
  }
  return aggregator.finish({
    aborted: state.fatal !== null || state.lastWindowAllErrors,
    degraded,
    durationMs: performance.now() - startedAt
  })
}
