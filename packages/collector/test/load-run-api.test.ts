import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCollector, type Collector, type LiveEvent } from '../src/index'

let collector: Collector
let target: Server

afterEach(async () => {
  await collector.close()
  if (target?.listening) await new Promise<void>((resolve) => target.close(() => resolve()))
})

async function startTarget(): Promise<string> {
  target = createServer((request, response) => {
    response.writeHead(200)
    response.end('ok')
  })
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  const address = target.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}`
}

describe('load run api', () => {
  it('executes a run, streams progress and persists the result', async () => {
    const targetUrl = await startTarget()
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    const events: LiveEvent[] = []
    collector.hub.subscribe((event) => {
      if (event.type === 'load-progress' || event.type === 'load-finished') events.push(event)
    })
    const response = await fetch(`http://127.0.0.1:${port}/api/load-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scenario: {
          name: 'ui-run',
          baseUrl: targetUrl,
          targets: [{ method: 'GET', path: '/', expectStatus: ['2xx'] }],
          model: { kind: 'open', phases: [{ durationMs: 600, rps: 30 }] }
        },
        assertions: { errorRateMax: 0.1, targets: { 'GET /': { p95MaxMs: 5000 } } }
      })
    })
    expect(response.status).toBe(202)
    const { runId } = (await response.json()) as { runId: string }
    await vi.waitFor(
      () => expect(events.some((event) => event.type === 'load-finished' && event.runId === runId)).toBe(true),
      { timeout: 10000 }
    )
    expect(events.some((event) => event.type === 'load-progress')).toBe(true)
    const list = (await (await fetch(`http://127.0.0.1:${port}/api/load-runs`)).json()) as Array<{ id: string }>
    expect(list.map((entry) => entry.id)).toContain(runId)
    const detail = (await (await fetch(`http://127.0.0.1:${port}/api/load-runs/${runId}`)).json()) as {
      name: string
      assertions: { errorRateMax: number }
      assertionOutcomes: Array<{ name: string; passed: boolean }>
      result: { totalRequests: number }
    }
    expect(detail.name).toBe('ui-run')
    expect(detail.assertions.errorRateMax).toBe(0.1)
    expect(detail.assertionOutcomes.map((outcome) => outcome.name)).toEqual(['errorRateMax', 'GET / p95MaxMs'])
    expect(detail.assertionOutcomes.every((outcome) => outcome.passed)).toBe(true)
    expect(detail.result.totalRequests).toBeGreaterThan(0)
  }, 15000)

  it('rejects disallowed targets with 400', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    const response = await fetch(`http://127.0.0.1:${port}/api/load-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scenario: {
          name: 'bad',
          baseUrl: 'https://api.example.com',
          targets: [{ method: 'GET', path: '/' }],
          model: { kind: 'open', phases: [{ durationMs: 100, rps: 5 }] }
        }
      })
    })
    expect(response.status).toBe(400)
  })

  it('rejects hooksModule and allowRemoteHosts from the api', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    for (const forbidden of [{ hooksModule: '/tmp/evil.mjs' }, { allowRemoteHosts: ['api.example.com'] }]) {
      const response = await fetch(`http://127.0.0.1:${port}/api/load-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scenario: {
            name: 'forbidden',
            baseUrl: 'http://127.0.0.1:9',
            targets: [{ method: 'GET', path: '/' }],
            model: { kind: 'open', phases: [{ durationMs: 100, rps: 5 }] },
            ...forbidden
          }
        })
      })
      expect(response.status).toBe(400)
      expect(((await response.json()) as { error: string }).error).toMatch(/hooksModule|allowRemoteHosts/)
    }
  })

  it('honours the server-side remote host allowlist', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, load: { allowRemoteHosts: ['api.example.com'], maxDurationMs: 1000 } })
    const { port } = await collector.listen()
    const response = await fetch(`http://127.0.0.1:${port}/api/load-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scenario: {
          name: 'remote',
          baseUrl: 'http://api.example.com:9',
          targets: [{ method: 'GET', path: '/' }],
          model: { kind: 'open', phases: [{ durationMs: 50, rps: 1 }] }
        }
      })
    })
    expect(response.status).toBe(202)
  })

  it('enforces bounds on rate, duration, workers and targets', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, load: { maxRps: 100, maxDurationMs: 1000, maxWorkers: 2, maxTargets: 1 } })
    const { port } = await collector.listen()
    const base = {
      name: 'bounded',
      baseUrl: 'http://127.0.0.1:9',
      targets: [{ method: 'GET', path: '/' }],
      model: { kind: 'open', phases: [{ durationMs: 100, rps: 5 }] }
    }
    const overrides = [
      { model: { kind: 'open', phases: [{ durationMs: 100, rps: 1000 }] } },
      { model: { kind: 'open', phases: [{ durationMs: 5000, rps: 5 }] } },
      { model: { kind: 'closed', concurrency: 100000, durationMs: 100 } },
      { workers: 64 },
      { targets: [{ method: 'GET', path: '/' }, { method: 'GET', path: '/b' }] },
      { targets: [{ method: 'GET', path: 'http://elsewhere.example/' }] },
      { baseUrl: 'file:///etc/passwd' },
      { targets: [{ method: 'GET', path: '/', expectStatus: [999] }] },
      { targets: [{ method: 'GET', path: '/', expectStatus: ['6xx'] }] },
      { unknownField: true }
    ]
    for (const override of overrides) {
      const response = await fetch(`http://127.0.0.1:${port}/api/load-runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scenario: { ...base, ...override } })
      })
      expect(response.status, JSON.stringify(override)).toBe(400)
    }
  })

  it('runs one load test at a time', async () => {
    const targetUrl = await startTarget()
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    const body = JSON.stringify({
      scenario: {
        name: 'single',
        baseUrl: targetUrl,
        targets: [{ method: 'GET', path: '/' }],
        model: { kind: 'open', phases: [{ durationMs: 800, rps: 10 }] }
      }
    })
    const first = await fetch(`http://127.0.0.1:${port}/api/load-runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    expect(first.status).toBe(202)
    const second = await fetch(`http://127.0.0.1:${port}/api/load-runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    expect(second.status).toBe(409)
    const events: LiveEvent[] = []
    collector.hub.subscribe((event) => events.push(event))
    await vi.waitFor(() => expect(events.some((event) => event.type === 'load-finished')).toBe(true), { timeout: 10000 })
    const third = await fetch(`http://127.0.0.1:${port}/api/load-runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
    expect(third.status).toBe(202)
  }, 20000)

  it('serves the safe projection of meta', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, meta: { collector: { retentionRows: 42 } } })
    const { port } = await collector.listen()
    expect(await (await fetch(`http://127.0.0.1:${port}/api/meta`)).json()).toEqual({
      meta: { collector: { retentionRows: 42 } }
    })
  })
})
