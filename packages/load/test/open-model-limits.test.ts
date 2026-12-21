import { createServer, type RequestListener, type Server } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runLoadTestInProcess } from '../src/run'
import { runWorkerLoop } from '../src/worker-loop'
import type { LoadScenario, SampleEntry, WorkerDoneMessage, WorkerMessage } from '../src/types'

let server: Server | undefined

afterEach(async () => {
  const running = server
  server = undefined
  if (running === undefined) return
  running.closeAllConnections()
  await new Promise<void>((resolve) => running.close(() => resolve()))
})

async function startTarget(handler: RequestListener): Promise<string> {
  const target = createServer(handler)
  server = target
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  const address = target.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}`
}

function openScenario(baseUrl: string, phases: Array<{ durationMs: number; rps: number }>): LoadScenario {
  return { name: 'limits', baseUrl, targets: [{ method: 'GET', path: '/' }], model: { kind: 'open', phases } }
}

async function runWorker(
  scenario: LoadScenario,
  limits: { maxInFlight?: number; drainGraceMs?: number }
): Promise<{ samples: SampleEntry[]; done: WorkerDoneMessage; elapsedMs: number }> {
  const messages: WorkerMessage[] = []
  const startedAt = performance.now()
  await runWorkerLoop({ scenario, workerIndex: 0, workerCount: 1, ...limits }, (message) => messages.push(message))
  const done = messages.find((message) => message.type === 'done')
  if (done?.type !== 'done') throw new Error('worker did not finish')
  return {
    samples: messages.flatMap((message) => (message.type === 'samples' ? message.entries : [])),
    done,
    elapsedMs: performance.now() - startedAt
  }
}

describe('open model limits', { timeout: 15000 }, () => {
  it('caps requests in flight and counts the ticks it could not send', async () => {
    let openRequests = 0
    const baseUrl = await startTarget(() => {
      openRequests += 1
    })
    const { samples, done, elapsedMs } = await runWorker(openScenario(baseUrl, [{ durationMs: 500, rps: 200 }]), { maxInFlight: 10, drainGraceMs: 200 })
    expect(openRequests).toBe(10)
    expect(done.attempted).toBe(10)
    expect(done.droppedRequests).toBe(90)
    expect(samples).toHaveLength(10)
    expect(samples.every((sample) => sample.statusCode === 0)).toBe(true)
    expect(elapsedMs).toBeLessThan(2500)
  })

  it('caps requests in flight by default', async () => {
    const baseUrl = await startTarget(() => {})
    const { done } = await runWorker(openScenario(baseUrl, [{ durationMs: 500, rps: 10_000 }]), { drainGraceMs: 50 })
    expect(done.attempted).toBeLessThanOrEqual(1024)
    expect(done.attempted + (done.droppedRequests ?? 0)).toBe(5000)
  })

  it('reports no dropped requests for a target that keeps up', async () => {
    const baseUrl = await startTarget((request, response) => response.end('ok'))
    const { done, samples } = await runWorker(openScenario(baseUrl, [{ durationMs: 500, rps: 400 }]), {})
    expect(done.droppedRequests).toBe(0)
    expect(samples).toHaveLength(200)
  })

  it('does not carry the overshoot of a slow phase into the next one', async () => {
    const baseUrl = await startTarget((request, response) => response.end('ok'))
    const phases = [{ durationMs: 50, rps: 0.000001 }, { durationMs: 300, rps: 50 }]
    const { samples, elapsedMs } = await runWorker(openScenario(baseUrl, phases), {})
    expect(samples).toHaveLength(16)
    expect(elapsedMs).toBeLessThan(2000)
  })

  it('stops waiting for a request hook that never settles', async () => {
    const baseUrl = await startTarget((request, response) => response.end('ok'))
    const hooksModule = join(mkdtempSync(join(tmpdir(), 'apiscope-hooks-')), 'hooks.mjs')
    writeFileSync(hooksModule, 'export function beforeRequest() { return new Promise(() => {}) }\n')
    const { elapsedMs } = await runWorker({ ...openScenario(baseUrl, [{ durationMs: 100, rps: 50 }]), hooksModule }, { drainGraceMs: 100 })
    expect(elapsedMs).toBeLessThan(2500)
  })

  it('bounds the closed model by the same deadline', async () => {
    const baseUrl = await startTarget(() => {})
    const scenario: LoadScenario = { ...openScenario(baseUrl, []), model: { kind: 'closed', concurrency: 3, durationMs: 200 } }
    const { samples, elapsedMs } = await runWorker(scenario, { drainGraceMs: 100 })
    expect(samples).toHaveLength(3)
    expect(elapsedMs).toBeLessThan(2500)
  })

  it('does not mark a run as aborted because a few last requests hit the deadline', async () => {
    let requestCount = 0
    const baseUrl = await startTarget((request, response) => {
      requestCount += 1
      if (requestCount !== 20) response.end('ok')
    })
    const result = await runLoadTestInProcess(openScenario(baseUrl, [{ durationMs: 500, rps: 100 }]), {}, { drainGraceMs: 600 })
    expect(result.aborted).toBe(false)
    expect(result.transportErrorCount).toBe(1)
    expect(result.droppedRequests).toBe(0)
  })

  it('marks a run as aborted when the target never answered', async () => {
    const baseUrl = await startTarget(() => {})
    const result = await runLoadTestInProcess(openScenario(baseUrl, [{ durationMs: 200, rps: 50 }]), {}, { drainGraceMs: 100, maxInFlight: 4 })
    expect(result.aborted).toBe(true)
    expect(result.droppedRequests).toBe(6)
  })

  it('stays aborted when the target dies during the run and one request hangs', async () => {
    let requestCount = 0
    const baseUrl = await startTarget((request, response) => {
      requestCount += 1
      if (requestCount <= 10) response.end('ok')
      else if (requestCount > 11) request.socket.destroy()
    })
    const result = await runLoadTestInProcess(openScenario(baseUrl, [{ durationMs: 800, rps: 100 }]), {}, { drainGraceMs: 500 })
    expect(result.statusDistribution['200']).toBe(10)
    expect(result.aborted).toBe(true)
  })

  it('marks a run as aborted when no request ever left a hanging hook', async () => {
    const baseUrl = await startTarget((request, response) => response.end('ok'))
    const hooksModule = join(mkdtempSync(join(tmpdir(), 'apiscope-hooks-')), 'hooks.mjs')
    writeFileSync(hooksModule, 'export function beforeRequest() { return new Promise(() => {}) }\n')
    const result = await runLoadTestInProcess({ ...openScenario(baseUrl, [{ durationMs: 100, rps: 50 }]), hooksModule }, {}, { drainGraceMs: 100 })
    expect(result.totalRequests).toBe(0)
    expect(result.aborted).toBe(true)
  })
})
