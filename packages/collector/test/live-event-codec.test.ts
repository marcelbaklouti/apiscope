import { describe, expect, it } from 'vitest'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { createLiveEventCodec } from '../src/live/event-codec'
import { parseLiveEvent } from '../src/live/event-validation'
import type { LiveEvent } from '../src/live-events'
import { InProcessLiveTransport } from '../src/live-hub'
import { IngestProcessor } from '../src/ingest'
import { createMetrics } from '../src/metrics'
import { exportRequestToSpans, spansToExportRequest } from '../src/otlp/mapping'
import { createKeepAllSampler } from '../src/sampling/sampler'
import { SqliteSpanStore } from '../src/store'

const span: RequestSpan = {
  id: 's1',
  traceId: 't1',
  method: 'QUERY',
  routePattern: '/a',
  actualPath: '/a',
  statusCode: 200,
  timing: { start: 1, ttfb: null, duration: 2 },
  framework: 'express',
  runtime: 'node'
}
const childSpan: ChildSpan = {
  kind: 'db',
  id: 'c1',
  parentSpanId: 's1',
  traceId: 't1',
  timing: { start: 1, ttfb: null, duration: 1 },
  system: 'postgresql',
  statement: 'select 1',
  operation: 'SELECT',
  target: null,
  rowCount: 1
}
const everyEvent: LiveEvent[] = [
  { type: 'spans', appName: 'web', spans: [span], childSpans: [childSpan] },
  { type: 'spans', appName: 'web', spans: [], childSpans: [childSpan] },
  { type: 'registry', appName: 'web', routes: [{ method: 'GET', pattern: '/a' }] },
  { type: 'registry', appName: 'web', routes: [] },
  { type: 'app-connected', app: { name: 'web', framework: 'express', runtime: 'node', pid: 7 } },
  { type: 'app-disconnected', appName: 'web' },
  { type: 'dropped', appName: 'web', droppedCount: 3 },
  { type: 'load-progress', runId: 'r', name: 'smoke', snapshot: { totalRequests: 1, errorCount: 0, latencyP95: 2.5 } },
  { type: 'load-finished', runId: 'r', ok: true },
  { type: 'spans-cleared' }
]
const secret = '4f1c2b3a5d6e7f8091a2b3c4d5e6f708'

describe('parseLiveEvent', () => {
  it.each(everyEvent.map((event) => [event.type, event] as const))('passes a valid %s event unchanged', (_type, event) => {
    expect(parseLiveEvent(JSON.parse(JSON.stringify(event)))).toEqual(event)
  })

  it.each([
    ['a non-object', 7],
    ['an unknown type', { type: 'run-script' }],
    ['spans that are not an array', { type: 'spans', appName: 'web', spans: 'x', childSpans: [] }],
    ['only malformed spans', { type: 'spans', appName: 'web', spans: [{ id: {} }], childSpans: [] }],
    ['a missing app', { type: 'app-connected' }],
    ['an unknown runtime', { type: 'app-connected', app: { name: 'a', framework: 'b', runtime: 'php' } }],
    ['a numeric app name', { type: 'app-disconnected', appName: 1 }],
    ['a negative drop count', { type: 'dropped', appName: 'web', droppedCount: -1 }],
    ['an oversized name', { type: 'app-disconnected', appName: 'x'.repeat(5000) }]
  ])('rejects %s', (_label, value) => {
    expect(parseLiveEvent(value)).toBeNull()
  })

  it('drops malformed spans and unknown fields but keeps the rest', () => {
    const event = parseLiveEvent({ type: 'spans', appName: 'web', spans: [span, { id: 1 }], childSpans: [], injected: true })
    expect(event).toEqual({ type: 'spans', appName: 'web', spans: [span], childSpans: [] })
  })
})

describe('events published by ingest', () => {
  it('reach other replicas unchanged, whether they came from an adapter or OTLP', async () => {
    const published: LiveEvent[] = []
    const hub = new InProcessLiveTransport()
    hub.subscribe((event) => published.push(event))
    const store = new SqliteSpanStore(':memory:')
    const processor = new IngestProcessor(store, hub, createKeepAllSampler(), createMetrics())
    const payload = { headers: { 'content-type': 'text/plain', authorization: '[redacted]' }, body: 'é'.repeat(32_000), truncated: true, redactedHeaders: ['authorization'] }
    const fullSpan: RequestSpan = {
      ...span,
      parentSpanId: 'p1',
      loadRunId: 'l1',
      statusCode: 503,
      actualPath: `/a?q=${'x'.repeat(5000)}`,
      error: { message: 'm'.repeat(20_000), name: 'Error', digest: 'd', stack: 's'.repeat(40_000) },
      request: payload,
      response: payload
    }
    await processor.ingestSpans('adapter', [fullSpan], [{ ...childSpan, statement: 'ü'.repeat(30_000) } as ChildSpan], 2)
    const otlpParent = { ...span, id: 'aaaaaaaaaaaaaaaa', traceId: 'b'.repeat(32) }
    const otlpChild = { ...childSpan, id: 'cccccccccccccccc', parentSpanId: 'aaaaaaaaaaaaaaaa', traceId: 'b'.repeat(32) }
    const fromOtlp = exportRequestToSpans(spansToExportRequest([otlpParent], [otlpChild], { serviceName: 'demo' }))
    await processor.ingestSpans('otlp', fromOtlp.spans, fromOtlp.childSpans)
    expect(published.map((event) => event.type)).toEqual(['spans', 'dropped', 'spans'])
    for (const event of published) {
      const received = JSON.parse(JSON.stringify(event)) as unknown
      expect(parseLiveEvent(received)).toEqual(received)
    }
    await store.close()
  })
})

describe('createLiveEventCodec', () => {
  const event: LiveEvent = { type: 'dropped', appName: 'web', droppedCount: 3 }

  it('keeps the 0.2.1 wire format without a secret', () => {
    const codec = createLiveEventCodec({ channel: 'c' })
    expect(codec.encode(event)).toBe(JSON.stringify(event))
    expect(codec.decode(JSON.stringify(event))).toEqual(event)
    expect(codec.decode('{broken')).toBeNull()
  })

  it('round-trips signed events between replicas and rejects a replay', () => {
    const publisher = createLiveEventCodec({ channel: 'c', secret })
    const subscriber = createLiveEventCodec({ channel: 'c', secret })
    const payload = publisher.encode(event)
    expect(subscriber.decode(payload)).toEqual(event)
    expect(subscriber.decode(payload)).toBeNull()
  })

  it('rejects unsigned, tampered, foreign and outdated events', () => {
    const publisher = createLiveEventCodec({ channel: 'c', secret, now: () => 1_000_000 })
    const subscriber = createLiveEventCodec({ channel: 'c', secret, now: () => 1_000_000 })
    expect(subscriber.decode(JSON.stringify(event))).toBeNull()
    expect(subscriber.decode(publisher.encode(event).replace('"web"', '"wob"'))).toBeNull()
    expect(subscriber.decode(createLiveEventCodec({ channel: 'c', secret: secret.replace('4', '5'), now: () => 1_000_000 }).encode(event))).toBeNull()
    expect(subscriber.decode(createLiveEventCodec({ channel: 'other', secret, now: () => 1_000_000 }).encode(event))).toBeNull()
    expect(createLiveEventCodec({ channel: 'c', secret, now: () => 1_100_000 }).decode(publisher.encode(event))).toBeNull()
  })

  it('refuses a short secret without echoing it', () => {
    expect(() => createLiveEventCodec({ channel: 'c', secret: 'short-secret' })).toThrow(/production\.liveTransport\.secret must be at least 32 bytes/)
    expect(() => createLiveEventCodec({ channel: 'c', secret: 'short-secret' })).not.toThrow(/short-secret/)
  })
})
