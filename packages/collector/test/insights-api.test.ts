import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeWireMessage, PROTOCOL_VERSION } from '@apiscope/core'
import type { CapturedPayload, DbChildSpan, RequestSpan } from '@apiscope/core'
import { createCollector, type Collector } from '../src/index'
import type { SpanStore } from '../src/store-interface'

let collector: Collector

afterEach(async () => {
  await collector.close()
})

function jsonBig(): CapturedPayload {
  return { headers: { 'content-type': 'application/json', 'content-length': '30000' }, truncated: false, redactedHeaders: [] }
}

async function seed(collector: Collector) {
  await collector.store.replaceRoutes('demo', [{ method: 'GET', pattern: '/api/report' }])
  const spans: RequestSpan[] = Array.from({ length: 40 }, (_unused, index) => ({
    id: `s-${index}`,
    traceId: `t-${index}`,
    method: 'GET',
    routePattern: '/api/report',
    actualPath: '/api/report',
    statusCode: 200,
    timing: { start: 0, ttfb: 5, duration: 60 },
    framework: 'express',
    runtime: 'node',
    response: jsonBig()
  }))
  await collector.store.insertBatch('demo', { spans, childSpans: [] })
}

describe('GET /api/insights', () => {
  it('reuses the last analysis until new spans arrive', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    await seed(collector)
    const recentSpansSpy = vi.spyOn(collector.store, 'recentSpansByApp')
    const insightsUrl = `http://127.0.0.1:${port}/api/insights`
    const first = (await (await fetch(insightsUrl)).json()) as { windowSampleSize: number }
    const second = (await (await fetch(insightsUrl)).json()) as { windowSampleSize: number }
    expect(second).toEqual(first)
    expect(recentSpansSpy).toHaveBeenCalledTimes(1)
    await fetch(`http://127.0.0.1:${port}/ingest`, {
      method: 'POST',
      body: encodeWireMessage({ type: 'handshake', protocolVersion: PROTOCOL_VERSION, app: { name: 'demo', framework: 'express', runtime: 'node' }, routes: [{ method: 'GET', pattern: '/api/report' }] })
    })
    await fetch(`http://127.0.0.1:${port}/ingest`, {
      method: 'POST',
      headers: { 'x-apiscope-app': 'demo' },
      body: encodeWireMessage({
        type: 'span-batch',
        protocolVersion: PROTOCOL_VERSION,
        spans: [{ id: 'fresh', traceId: 'fresh', method: 'GET', routePattern: '/api/report', actualPath: '/api/report', statusCode: 200, timing: { start: 0, ttfb: 5, duration: 60 }, framework: 'express', runtime: 'node' }],
        childSpans: [],
        droppedCount: 0
      })
    })
    const third = (await (await fetch(insightsUrl)).json()) as { windowSampleSize: number }
    expect(third.windowSampleSize).toBe(first.windowSampleSize + 1)
  })

  it('returns findings over a seeded store', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    await seed(collector)
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/insights`)).json()) as {
      findings: Array<{ ruleId: string }>
      rulesRun: string[]
      insufficientData: boolean
      advisorEnabled: boolean
      slowRequestMs: number
      windowSampleSize: number
    }
    expect(body.advisorEnabled).toBe(true)
    expect(body.slowRequestMs).toBe(500)
    expect(body.insufficientData).toBe(false)
    expect(body.windowSampleSize).toBe(40)
    expect(body.findings.some((finding) => finding.ruleId === 'uncompressed-responses')).toBe(true)
  })

  it('reports insufficientData below the overall minimum sample size', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    await collector.store.insertBatch('demo', {
      spans: [
        { id: 's1', traceId: 't1', method: 'GET', routePattern: '/x', actualPath: '/x', statusCode: 200, timing: { start: 0, ttfb: 1, duration: 5 }, framework: 'express', runtime: 'node' }
      ],
      childSpans: []
    })
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/insights`)).json()) as { insufficientData: boolean }
    expect(body.insufficientData).toBe(true)
  })

  it('can be disabled via the advisor config option', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, advisor: { enabled: false } })
    const { port } = await collector.listen()
    await seed(collector)
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/insights`)).json()) as { advisorEnabled: boolean; findings: unknown[] }
    expect(body.advisorEnabled).toBe(false)
    expect(body.findings).toHaveLength(0)
  })

  it('honors a lowered slow-route threshold from advisor config', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, advisor: { thresholds: { slowRouteP95Ms: 10 }, rules: { 'slow-route': { minimumSampleSize: 5 } } } })
    const { port } = await collector.listen()
    await seed(collector)
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/insights`)).json()) as { findings: Array<{ ruleId: string }> }
    expect(body.findings.some((finding) => finding.ruleId === 'slow-route')).toBe(true)
  })

  it('attributes findings to the app that caused them when apps share a route', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    const spanOf = (id: string, statusCode: number) => ({
      id,
      traceId: 'a'.repeat(32),
      method: 'GET',
      routePattern: '/shared',
      actualPath: '/shared',
      statusCode,
      timing: { start: Date.now(), ttfb: 1, duration: 5 },
      framework: statusCode === 500 ? 'hono' : 'express',
      runtime: 'node' as const
    })
    await collector.store.insertBatch('healthy', { spans: Array.from({ length: 60 }, (unused, index) => spanOf(`healthy-${index}`, 200)), childSpans: [] })
    await collector.store.insertBatch('failing', { spans: Array.from({ length: 60 }, (unused, index) => spanOf(`failing-${index}`, 500)), childSpans: [] })
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/insights`)).json()) as {
      windowSampleSize: number
      findings: Array<{ ruleId: string; scope: { appName?: string }; fix: { framework: string } }>
    }
    const hotspots = body.findings.filter((finding) => finding.ruleId === 'error-hotspot')
    expect(hotspots.map((finding) => [finding.scope.appName, finding.fix.framework])).toEqual([['failing', 'hono']])
    expect(body.windowSampleSize).toBe(120)
  })

  it('degrades to an empty analysis when the store throws', async () => {
    const throwingStore = {
      recoveredFromCorruption: false,
      async insertBatch() {},
      async replaceRoutes() {},
      async listRoutes() { return [] },
      async recentSpans() { return [] },
      async recentSpansByApp() { return new Map() },
      async spansByLoadRun() { return [] },
      async searchSpans() { return [] },
      async clearSpans() {},
      async spanById() { return null },
      async childSpansByParentIds() { return new Map() },
      async routeStats(): Promise<never> { throw new Error('store down') },
      async insertLoadRun() {},
      async listLoadRuns() { return [] },
      async loadRunById() { return null },
      async init() {},
      async close() {}
    } satisfies SpanStore
    collector = createCollector({ dbPath: ':memory:', port: 0, store: throwingStore })
    const { port } = await collector.listen()
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/insights`)).json()) as { error?: string; findings: unknown[]; advisorEnabled: boolean }
    expect(body.error).toBe('analysis-failed')
    expect(body.findings).toHaveLength(0)
    expect(body.advisorEnabled).toBe(true)
  })
})
