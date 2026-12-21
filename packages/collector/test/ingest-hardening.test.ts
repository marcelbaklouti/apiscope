import { describe, expect, it } from 'vitest'
import { encodeWireMessage, PROTOCOL_VERSION, type ChildSpan, type RequestSpan } from '@apiscope/core'
import { IngestProcessor } from '../src/ingest'
import { KeptSpanLedger } from '../src/kept-spans'
import { LiveHub } from '../src/live-hub'
import { createMetrics } from '../src/metrics'
import { createKeepAllSampler, type Sampler } from '../src/sampling/sampler'
import type { SpanStore } from '../src/store-interface'

const serverNow = 1_800_000_000_000

function span(overrides: Partial<RequestSpan> = {}): RequestSpan {
  return {
    id: 'parent',
    traceId: 'trace',
    method: 'GET',
    routePattern: '/health',
    actualPath: '/health',
    statusCode: 200,
    timing: { start: serverNow, ttfb: null, duration: 2 },
    framework: 'hono',
    runtime: 'edge',
    ...overrides
  }
}

function child(id: string, overrides: Partial<Extract<ChildSpan, { kind: 'db' }>> = {}): ChildSpan {
  return {
    id,
    parentSpanId: 'parent',
    traceId: 'trace',
    kind: 'db',
    system: 'postgresql',
    statement: 'SELECT 1',
    operation: 'SELECT',
    target: null,
    rowCount: null,
    timing: { start: serverNow, ttfb: null, duration: 1 },
    ...overrides
  }
}

function setup(sampler: Sampler = createKeepAllSampler()) {
  const batches: Array<{ appName: string; spans: RequestSpan[]; childSpans: ChildSpan[] }> = []
  const routes: unknown[] = []
  const store = {
    insertBatch: async (appName: string, batch: { spans: RequestSpan[]; childSpans: ChildSpan[] }) => void batches.push({ appName, ...batch }),
    replaceRoutes: async (appName: string, entries: unknown) => void routes.push(entries)
  } as unknown as SpanStore
  const hub = new LiveHub()
  const droppedCounts: number[] = []
  hub.subscribe((event) => {
    if (event.type === 'dropped') droppedCounts.push(event.droppedCount)
  })
  const processor = new IngestProcessor(store, hub, sampler, createMetrics(), undefined, { now: () => serverNow })
  return { processor, batches, routes, droppedCounts }
}

describe('ingest bounds', () => {
  it('truncates oversized text and removes unknown fields before storing', async () => {
    const { processor, batches } = setup()
    const oversized = {
      ...span({
        actualPath: `/${'p'.repeat(1_000_000)}`,
        method: 'M'.repeat(1_000_000),
        request: { headers: { big: 'h'.repeat(1_000_000) }, body: 'b'.repeat(1_000_000), truncated: false, redactedHeaders: [] },
        error: { message: 'm'.repeat(1_000_000), stack: 's'.repeat(1_000_000) }
      }),
      padding: [{}, {}, {}]
    } as RequestSpan
    await processor.ingestSpans('demo', [oversized], [child('c', { statement: 'q'.repeat(1_000_000) })])
    expect(JSON.stringify(batches[0]).length).toBeLessThan(200_000)
    expect(batches[0]?.spans[0]).not.toHaveProperty('padding')
    expect(batches[0]?.spans[0]?.request?.truncated).toBe(true)
  })

  it('limits the total size of captured headers', async () => {
    const { processor, batches } = setup()
    const headers = Object.fromEntries(Array.from({ length: 200 }, (unused, index) => [`x-${index}`, 'v'.repeat(16_000)]))
    await processor.ingestSpans('demo', [span({ request: { headers, truncated: false, redactedHeaders: [] } })], [])
    expect(JSON.stringify(batches[0]).length).toBeLessThan(70_000)
    expect(batches[0]?.spans[0]?.request?.truncated).toBe(true)
  })

  it('moves start times from the far future to the server time and keeps old ones', async () => {
    const { processor, batches } = setup()
    const startingAt = (id: string, start: number) => span({ id, timing: { start, ttfb: null, duration: 1 } })
    await processor.ingestSpans(
      'demo',
      [startingAt('parent', 8e15), startingAt('slightly-ahead', serverNow + 4000), startingAt('old', 1000)],
      [child('late', { timing: { start: 8e15, ttfb: null, duration: 1 } })]
    )
    expect(batches[0]?.spans.map((entry) => entry.timing.start)).toEqual([serverNow, serverNow + 4000, 1000])
    expect(batches[0]?.childSpans[0]?.timing.start).toBe(serverNow)
  })

  it('shifts a whole batch when the clock of the app is ahead, so the waterfall stays intact', async () => {
    const { processor, batches } = setup()
    const ahead = serverNow + 299_000
    await processor.ingestSpans(
      'demo',
      [span({ timing: { start: ahead, ttfb: null, duration: 4000 } })],
      [child('late', { timing: { start: ahead + 2500, ttfb: null, duration: 1 } })]
    )
    expect(batches[0]?.spans[0]?.timing.start).toBe(serverNow - 2500)
    expect(batches[0]?.childSpans[0]?.timing.start).toBe(serverNow)
  })

  it('does not publish spans and children that the store refused', async () => {
    const published: Array<{ spans: string[]; childSpans: string[] }> = []
    const droppedCounts: number[] = []
    const store = { insertBatch: async () => ({ refusedSpanIds: ['parent'] }) } as unknown as SpanStore
    const hub = new LiveHub()
    hub.subscribe((event) => {
      if (event.type === 'spans') published.push({ spans: event.spans.map(({ id }) => id), childSpans: event.childSpans.map(({ id }) => id) })
      if (event.type === 'dropped') droppedCounts.push(event.droppedCount)
    })
    const processor = new IngestProcessor(store, hub, createKeepAllSampler(), createMetrics(), undefined, { now: () => serverNow })
    await processor.ingestSpans('intruder', [span(), span({ id: 'own' })], [child('forged'), child('genuine', { parentSpanId: 'own' })])
    await processor.ingestSpans('intruder', [], [child('forged-later')])
    expect(published).toEqual([{ spans: ['own'], childSpans: ['genuine'] }])
    expect(droppedCounts).toEqual([2])
  })

  it('refuses spans that skipped wire validation and counts them as dropped', async () => {
    const { processor, batches, droppedCounts } = setup()
    await processor.ingestSpans('demo', [span(), span({ id: 'i'.repeat(500_000) }), span({ id: 'odd', statusCode: 70_000 })], [])
    expect(batches[0]?.spans.map((entry) => entry.id)).toEqual(['parent'])
    expect(droppedCounts).toEqual([2])
  })

  it('keeps one copy of an id that repeats within a batch', async () => {
    const { processor, batches } = setup()
    await processor.ingestSpans('demo', Array.from({ length: 2000 }, () => span()), Array.from({ length: 50 }, () => child('same')))
    expect(batches[0]?.spans).toHaveLength(1)
    expect(batches[0]?.childSpans).toHaveLength(1)
  })

  it('caps child spans per parent across batches and reports what it dropped', async () => {
    const { processor, batches, droppedCounts } = setup()
    for (const batch of ['a', 'b']) {
      await processor.ingestSpans('demo', [span()], Array.from({ length: 1500 }, (unused, index) => child(`${batch}-${index}`)))
    }
    expect(batches.map((batch) => batch.childSpans.length)).toEqual([1500, 500])
    expect(droppedCounts).toEqual([1000])
  })

  it('refuses child spans that name a parent of another app', async () => {
    const { processor, batches } = setup()
    await processor.ingestSpans('billing', [span()], [])
    await processor.ingestSpans('intruder', [], [child('forged')])
    await processor.ingestSpans('billing', [], [child('genuine')])
    expect(batches.map((batch) => batch.childSpans.map((entry) => entry.id))).toEqual([[], [], ['genuine']])
  })

  it('keeps the children of every span in a batch larger than its memory of recent spans', async () => {
    const { processor, batches } = setup()
    const spans = Array.from({ length: 25_000 }, (unused, index) => span({ id: `span-${index}` }))
    await processor.ingestSpans('demo', spans, [child('first', { parentSpanId: 'span-0' }), child('last', { parentSpanId: 'span-24999' })])
    expect(batches[0]?.childSpans.map((entry) => entry.id)).toEqual(['first', 'last'])
  })

  it('truncates registered routes and hands the app name to the sampler', async () => {
    const sampledApps: unknown[] = []
    const { processor, routes } = setup({ keep: (entry, appName) => sampledApps.push(appName) > 0 })
    await processor.process(
      encodeWireMessage({ type: 'registry-update', protocolVersion: PROTOCOL_VERSION, routes: [{ method: 'GET', pattern: `/${'r'.repeat(100_000)}` }] }),
      { appName: 'demo' }
    )
    expect(JSON.stringify(routes).length).toBeLessThan(3000)
    await processor.ingestSpans('demo', [span()], [])
    expect(sampledApps).toEqual(['demo'])
  })

  it('answers invalid messages with a short error', async () => {
    const { processor } = setup()
    const hugeVersion = await processor.process(JSON.stringify({ protocolVersion: Array.from({ length: 100_000 }, () => ({})) }), { appName: 'demo' })
    expect(JSON.stringify(hugeVersion).length).toBeLessThan(200)
    const textVersion = await processor.process(JSON.stringify({ protocolVersion: 'v'.repeat(100_000) }), { appName: 'demo' })
    expect(JSON.stringify(textVersion).length).toBeLessThan(300)
    const emptyRoutes = await processor.process(
      JSON.stringify({ type: 'registry-update', protocolVersion: PROTOCOL_VERSION, routes: Array.from({ length: 9_000 }, () => ({})) }),
      { appName: 'demo' }
    )
    expect(JSON.stringify(emptyRoutes).length).toBeLessThan(5000)
  })
})

describe('KeptSpanLedger', () => {
  it('never lets one busy app push out the spans of another app', () => {
    const ledger = new KeptSpanLedger({ maxSpansPerApp: 100, maxSpans: 1000 })
    ledger.remember('quiet', 'quiet-span')
    for (let index = 0; index < 5000; index += 1) {
      ledger.remember('busy', `busy-${index}`)
      ledger.trim('busy')
    }
    expect(ledger.has('quiet', 'quiet-span')).toBe(true)
    expect(ledger.size).toBeLessThanOrEqual(111)
  })

  it('stays within its total size for any number of apps', () => {
    const ledger = new KeptSpanLedger({ maxSpansPerApp: 100, maxSpans: 1000 })
    for (let index = 0; index < 5000; index += 1) {
      ledger.remember(`app-${index}`, 'span')
      ledger.trim(`app-${index}`)
    }
    expect(ledger.size).toBeLessThanOrEqual(1100)
    expect(ledger.has('app-4999', 'span')).toBe(true)
  })
})
