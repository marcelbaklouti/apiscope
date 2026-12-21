import { monitorEventLoopDelay } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { Pool } from 'undici'
import type { Dispatcher } from 'undici'
import { formatTraceparent, newSpanId, newTraceId } from '@apiscope/core'
import { DEFAULT_DRAIN_GRACE_MS, scenarioDurationMs } from './run-limits'
import type { LoadTarget, OpenPhase, SampleEntry, WorkerInput, WorkerMessage } from './types'

const POOL_CONNECTIONS = 128
const DEFAULT_MAX_IN_FLIGHT = POOL_CONNECTIONS * 8
const RESPONSE_TIMEOUT_MS = 60_000
const CATCH_UP_MS = 250
const MAX_UNINTERRUPTED_SEND_MS = 10
const ABORT_SETTLE_MS = 1000

interface PreparedRequest {
  method: string
  path: string
  headers?: Record<string, string>
  body?: string
}

interface Hooks {
  setup?(): Promise<void> | void
  beforeRequest?(
    request: PreparedRequest,
    context: { targetIndex: number; iteration: number; workerIndex: number }
  ): PreparedRequest | void | Promise<PreparedRequest | void>
}

function sleep(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs))
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function settlesWithin(work: Promise<unknown>, limitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, limitMs))
  })
  try {
    return await Promise.race([work.then(() => true), expired])
  } finally {
    clearTimeout(timer)
  }
}

function buildTargetPicker(targets: LoadTarget[]): () => number {
  const cumulative: number[] = []
  let total = 0
  for (const target of targets) {
    total += target.weight ?? 1
    cumulative.push(total)
  }
  return () => {
    const roll = Math.random() * total
    for (let index = 0; index < cumulative.length; index += 1) {
      if (roll < cumulative[index]!) return index
    }
    return cumulative.length - 1
  }
}

async function loadHooks(hooksModule: string | undefined): Promise<Hooks> {
  if (hooksModule === undefined) return {}
  const imported = (await import(pathToFileURL(hooksModule).href)) as Hooks
  if (imported.setup !== undefined) await imported.setup()
  return imported
}

export async function runWorkerLoop(input: WorkerInput, emit: (message: WorkerMessage) => void): Promise<void> {
  const { scenario, workerIndex, workerCount } = input
  const runId = input.runId ?? newTraceId().slice(0, 16)
  const hooks = await loadHooks(scenario.hooksModule)
  const pool = new Pool(scenario.baseUrl, {
    connections: POOL_CONNECTIONS,
    headersTimeout: RESPONSE_TIMEOUT_MS,
    bodyTimeout: RESPONSE_TIMEOUT_MS
  })
  const maxInFlight = input.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT
  const lagMonitor = monitorEventLoopDelay({ resolution: 10 })
  lagMonitor.enable()
  const pickTarget = buildTargetPicker(scenario.targets)
  const warmupMs = scenario.warmupMs ?? 0
  const startedAt = performance.now()
  const warmupEndsAt = startedAt + warmupMs
  const deadline = startedAt + scenarioDurationMs(scenario)
  const abortAt = deadline + (input.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS)

  let pendingSamples: SampleEntry[] = []
  let attempted = 0
  let maxScheduleDeviationMs = 0
  let iteration = 0
  let droppedRequests = 0
  let stoppedAtDeadline = false
  let finished = false
  const inFlight = new Set<Promise<void>>()

  const flush = () => {
    if (pendingSamples.length === 0) return
    emit({ type: 'samples', entries: pendingSamples, ...(stoppedAtDeadline ? { stoppedAtDeadline } : {}) })
    pendingSamples = []
  }
  const flushTimer = setInterval(flush, 250)
  flushTimer.unref?.()

  const record = (sample: SampleEntry, completedAt: number) => {
    if (finished || completedAt < warmupEndsAt) return
    pendingSamples.push(sample)
    if (pendingSamples.length >= 500) flush()
  }

  const fire = async (targetIndex: number, intendedAt: number): Promise<void> => {
    attempted += 1
    const currentIteration = iteration
    iteration += 1
    const target = scenario.targets[targetIndex]!
    let prepared: PreparedRequest = {
      method: target.method,
      path: target.path,
      ...(target.headers === undefined ? {} : { headers: target.headers }),
      ...(target.body === undefined ? {} : { body: target.body })
    }
    let requestTraceId = ''
    try {
      if (hooks.beforeRequest !== undefined) {
        const replaced = await hooks.beforeRequest(prepared, {
          targetIndex,
          iteration: currentIteration,
          workerIndex
        })
        if (replaced !== undefined) prepared = replaced
      }
      requestTraceId = newTraceId()
      const requestSpanId = newSpanId()
      const injectedHeaders: Record<string, string> = {
        ...(prepared.headers ?? {}),
        traceparent: formatTraceparent({ traceId: requestTraceId, spanId: requestSpanId, sampled: true }),
        'apiscope-load-run': runId
      }
      prepared = { ...prepared, headers: injectedHeaders }
      const response = await pool.request({
        method: prepared.method as Dispatcher.HttpMethod,
        path: prepared.path,
        ...(prepared.headers === undefined ? {} : { headers: prepared.headers }),
        ...(prepared.body === undefined ? {} : { body: prepared.body })
      })
      await response.body.dump()
      const completedAt = performance.now()
      record(
        { latencyMs: completedAt - intendedAt, statusCode: response.statusCode, targetIndex, traceId: requestTraceId },
        completedAt
      )
    } catch (error) {
      const completedAt = performance.now()
      record(
        {
          latencyMs: completedAt - intendedAt,
          statusCode: 0,
          targetIndex,
          errorMessage: error instanceof Error ? error.message : String(error),
          ...(requestTraceId === '' ? {} : { traceId: requestTraceId })
        },
        completedAt
      )
    }
  }

  const launch = (targetIndex: number, intendedAt: number): void => {
    const work = fire(targetIndex, intendedAt).finally(() => inFlight.delete(work))
    inFlight.add(work)
  }

  const drop = (intendedAt: number, count: number): void => {
    if (intendedAt >= warmupEndsAt) droppedRequests += count
  }

  const runOpenPhases = async (phases: OpenPhase[]): Promise<void> => {
    let phaseStartsAt = startedAt
    let lastYieldAt = startedAt
    for (const phase of phases) {
      const phaseRps = phase.rps / workerCount
      const intervalMs = phaseRps <= 0 ? phase.durationMs : 1000 / phaseRps
      const phaseEndsAt = phaseStartsAt + phase.durationMs
      const tickCount = Math.max(1, Math.ceil(Math.round((phase.durationMs / intervalMs) * 1e6) / 1e6))
      for (let tick = 0; tick < tickCount; tick += 1) {
        const intendedAt = phaseStartsAt + tick * intervalMs
        const now = performance.now()
        if (now > deadline + CATCH_UP_MS) {
          drop(intendedAt, tickCount - tick)
          break
        }
        if (now < intendedAt) {
          await sleep(intendedAt - now)
          lastYieldAt = performance.now()
        } else if (now - lastYieldAt > MAX_UNINTERRUPTED_SEND_MS) {
          await yieldToEventLoop()
          lastYieldAt = performance.now()
        }
        if (inFlight.size >= maxInFlight) {
          drop(intendedAt, 1)
          continue
        }
        maxScheduleDeviationMs = Math.max(maxScheduleDeviationMs, performance.now() - intendedAt)
        launch(pickTarget(), intendedAt)
      }
      phaseStartsAt = phaseEndsAt
    }
    await Promise.allSettled([...inFlight])
  }

  const runClosedLoops = async (concurrency: number): Promise<void> => {
    const loops = Math.max(1, Math.ceil(concurrency / workerCount))
    const loop = async (): Promise<void> => {
      while (performance.now() < deadline) {
        const intendedAt = performance.now()
        await fire(pickTarget(), intendedAt)
      }
    }
    await Promise.allSettled(Array.from({ length: loops }, () => loop()))
  }

  const work = scenario.model.kind === 'open' ? runOpenPhases(scenario.model.phases) : runClosedLoops(scenario.model.concurrency)
  if (await settlesWithin(work, abortAt - performance.now())) {
    await pool.close()
  } else {
    flush()
    stoppedAtDeadline = true
    await pool.destroy(new Error('request aborted: no response before the end of the load run'))
    await settlesWithin(work, ABORT_SETTLE_MS)
  }

  clearInterval(flushTimer)
  flush()
  finished = true
  lagMonitor.disable()
  emit({
    type: 'done',
    eventLoopLagP99Ms: lagMonitor.percentile(99) / 1_000_000,
    maxScheduleDeviationMs,
    attempted,
    droppedRequests,
    ...(stoppedAtDeadline ? { stoppedAtDeadline } : {})
  })
}
