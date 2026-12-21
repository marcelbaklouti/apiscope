import type { ChildSpan, RequestSpan } from '@apiscope/core'
import type { SpanStore } from '../store-interface'

function span(overrides: Partial<RequestSpan>): RequestSpan {
  return {
    id: crypto.randomUUID(),
    traceId: 'trace',
    method: 'GET',
    routePattern: '/users/:id',
    actualPath: '/users/1',
    statusCode: 200,
    timing: { start: 1000, ttfb: 5, duration: 10 },
    framework: 'express',
    runtime: 'node',
    ...overrides
  }
}

const childSpanLimitPerParent = 2000
const routeStatsLimit = 1000

function fetchChild(id: string, parentSpanId: string, url = 'http://x', start = 1001): ChildSpan {
  return { id, parentSpanId, traceId: 'trace', kind: 'fetch', url, method: 'GET', statusCode: 200, timing: { start, ttfb: 1, duration: 3 } }
}

function childIds(childSpans: ChildSpan[] | undefined): string[] {
  return (childSpans ?? []).map((child) => child.id).sort()
}

type Describe = (name: string, fn: () => void) => void
type It = (name: string, fn: () => Promise<void> | void) => void
type Expect = (actual: unknown) => { toEqual(expected: unknown): void; toBeNull(): void; toHaveLength(n: number): void; not: { toBeNull(): void } }

export function runStoreConformance(
  createStore: () => Promise<SpanStore>,
  describe: Describe,
  it: It,
  expect: Expect
): void {
  describe('SpanStore conformance', () => {
    it('persists spans with child spans and reads by id', async () => {
      const store = await createStore()
      await store.init()
      const parent = span({ id: 'p1', error: { message: 'boom' } })
      await store.insertBatch('demo', {
        spans: [parent],
        childSpans: [
          { id: 'c1', parentSpanId: 'p1', traceId: 'trace', kind: 'fetch', url: 'http://x', method: 'GET', statusCode: 200, timing: { start: 1001, ttfb: 1, duration: 3 } }
        ]
      })
      const loaded = await store.spanById('p1')
      expect(loaded?.span).toEqual(parent)
      expect(loaded?.childSpans).toHaveLength(1)
      expect(await store.spanById('missing')).toBeNull()
      await store.close()
    })

    it('persists a db child span alongside a fetch child span', async () => {
      const store = await createStore()
      await store.init()
      const parent = span({ id: 'p-db' })
      await store.insertBatch('demo', {
        spans: [parent],
        childSpans: [
          { id: 'c-fetch', parentSpanId: 'p-db', traceId: 'trace', kind: 'fetch', url: 'http://x', method: 'GET', statusCode: 200, timing: { start: 1001, ttfb: 1, duration: 3 } },
          {
            id: 'c-db',
            parentSpanId: 'p-db',
            traceId: 'trace',
            kind: 'db',
            system: 'postgresql',
            statement: 'SELECT * FROM users WHERE id = $1',
            operation: 'SELECT',
            target: 'appdb',
            rowCount: 1,
            timing: { start: 1002, ttfb: null, duration: 2 }
          }
        ]
      })
      const loaded = await store.spanById('p-db')
      expect(loaded?.childSpans).toHaveLength(2)
      const dbChild = loaded?.childSpans.find((child) => child.kind === 'db')
      expect(dbChild?.kind === 'db' && dbChild.system).toEqual('postgresql')
      expect(dbChild?.kind === 'db' && dbChild.statement).toEqual('SELECT * FROM users WHERE id = $1')
      expect(dbChild?.kind === 'db' && dbChild.rowCount).toEqual(1)
      await store.close()
    })

    it('loads child spans for many parents in one call, ordered by start time', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('demo', {
        spans: [span({ id: 'batch-a' }), span({ id: 'batch-b' }), span({ id: 'batch-c' })],
        childSpans: [
          { id: 'a-late', parentSpanId: 'batch-a', traceId: 'trace', kind: 'fetch', url: 'http://x/2', method: 'GET', statusCode: 200, timing: { start: 1005, ttfb: 1, duration: 3 } },
          { id: 'a-early', parentSpanId: 'batch-a', traceId: 'trace', kind: 'fetch', url: 'http://x/1', method: 'GET', statusCode: 200, timing: { start: 1001, ttfb: 1, duration: 3 } },
          {
            id: 'b-db',
            parentSpanId: 'batch-b',
            traceId: 'trace',
            kind: 'db',
            system: 'postgresql',
            statement: 'SELECT 1',
            operation: 'SELECT',
            target: null,
            rowCount: null,
            timing: { start: 1002, ttfb: null, duration: 2 }
          }
        ]
      })
      const childrenByParent = await store.childSpansByParentIds(['batch-a', 'batch-b', 'batch-c', 'missing'])
      expect(childrenByParent.get('batch-a')?.map((child) => child.id)).toEqual(['a-early', 'a-late'])
      expect(childrenByParent.get('batch-b')?.map((child) => child.kind)).toEqual(['db'])
      expect(childrenByParent.get('batch-c') ?? []).toEqual([])
      expect(childrenByParent.get('missing') ?? []).toEqual([])
      expect((await store.childSpansByParentIds([])).size).toEqual(0)
      await store.close()
    })

    it('persists spans carrying a parent span id and load-run id', async () => {
      const store = await createStore()
      await store.init()
      const withLinkage = span({
        id: 'p2',
        parentSpanId: 'bbbbbbbbbbbbbbbb',
        loadRunId: 'ccccccccccccccccc'
      })
      await store.insertBatch('demo', { spans: [withLinkage], childSpans: [] })
      const loaded = await store.spanById('p2')
      expect(loaded?.span).toEqual(withLinkage)
      await store.close()
    })

    it('filters spans by load-run id', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('demo', {
        spans: [span({ id: 'lr1', loadRunId: 'run-a' }), span({ id: 'lr2' })],
        childSpans: []
      })
      const filtered = await store.spansByLoadRun('run-a', 10)
      expect(filtered.map((entry) => entry.id)).toEqual(['lr1'])
      await store.close()
    })

    it('searches spans by method, route, status, duration, app, path and time', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('shop', {
        spans: [
          span({ id: 's1', method: 'GET', routePattern: '/users/:id', actualPath: '/users/1', statusCode: 200, timing: { start: 100, ttfb: null, duration: 5 } }),
          span({ id: 's2', method: 'POST', routePattern: '/orders', actualPath: '/orders', statusCode: 503, timing: { start: 200, ttfb: null, duration: 250 } }),
          span({ id: 's3', method: 'GET', routePattern: '/users/:id', actualPath: '/users/2', statusCode: 404, timing: { start: 300, ttfb: null, duration: 40 } })
        ],
        childSpans: []
      })
      await store.insertBatch('billing', {
        spans: [span({ id: 's4', method: 'GET', routePattern: '/invoices', actualPath: '/invoices', statusCode: 200, error: { message: 'x' }, timing: { start: 400, ttfb: null, duration: 1 } })],
        childSpans: []
      })
      const ids = async (filter: Parameters<SpanStore['searchSpans']>[0]) => (await store.searchSpans(filter, 50)).map((entry) => entry.id)
      expect(await ids({})).toEqual(['s4', 's3', 's2', 's1'])
      expect(await ids({ method: 'GET' })).toEqual(['s4', 's3', 's1'])
      expect(await ids({ routePattern: '/users/:id' })).toEqual(['s3', 's1'])
      expect(await ids({ statusClass: '4xx' })).toEqual(['s3'])
      expect(await ids({ statusCode: 503 })).toEqual(['s2'])
      expect(await ids({ minDurationMs: 30 })).toEqual(['s3', 's2'])
      expect(await ids({ appName: 'billing' })).toEqual(['s4'])
      expect(await ids({ pathContains: 'users/2' })).toEqual(['s3'])
      expect(await ids({ errorsOnly: true })).toEqual(['s4', 's2'])
      expect(await ids({ before: 300 })).toEqual(['s2', 's1'])
      expect(await ids({ method: 'GET', statusClass: '2xx', appName: 'shop' })).toEqual(['s1'])
      expect(await ids({ pathContains: '%' })).toEqual([])
      expect(await ids({ pathContains: '_' })).toEqual([])
      expect(await ids({ pathContains: 'users_1' })).toEqual([])
      await store.insertBatch('shop', {
        spans: [span({ id: 's5', actualPath: '/reports/100%25_done\\x', timing: { start: 500, ttfb: null, duration: 1 } })],
        childSpans: []
      })
      expect(await ids({ pathContains: '100%25_done\\x' })).toEqual(['s5'])
      await store.close()
    })

    it('clears captured spans but keeps routes and load runs', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('demo', {
        spans: [span({ id: 'gone' })],
        childSpans: [{ id: 'gone-child', parentSpanId: 'gone', traceId: 'trace', kind: 'fetch', url: 'http://x', method: 'GET', statusCode: 200, timing: { start: 1, ttfb: 1, duration: 1 } }]
      })
      await store.replaceRoutes('demo', [{ method: 'GET', pattern: '/kept' }])
      await store.insertLoadRun({ id: 'kept-run', name: 'n', startedAt: 1, scenarioJson: '{}', resultJson: '{}' })
      await store.clearSpans()
      expect(await store.recentSpans(10)).toHaveLength(0)
      expect(await store.spanById('gone')).toBeNull()
      expect(await store.listRoutes()).toHaveLength(1)
      expect(await store.loadRunById('kept-run')).not.toBeNull()
      await store.close()
    })

    it('returns recent spans newest first', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('demo', { spans: [span({ id: 'a', timing: { start: 1, ttfb: null, duration: 1 } })], childSpans: [] })
      await store.insertBatch('demo', { spans: [span({ id: 'b', timing: { start: 2, ttfb: null, duration: 1 } })], childSpans: [] })
      const recent = await store.recentSpans(2)
      expect(recent[0]?.id).toEqual('b')
      await store.close()
    })

    it('returns the newest spans first even when they are days apart', async () => {
      const store = await createStore()
      await store.init()
      const dayMs = 24 * 60 * 60 * 1000
      const oldest = span({ id: 'gap-oldest', timing: { start: 1_700_000_000_000, ttfb: null, duration: 5 } })
      const middle = span({ id: 'gap-middle', timing: { start: 1_700_000_000_000 + 3 * dayMs, ttfb: null, duration: 5 } })
      const newest = span({ id: 'gap-newest', timing: { start: 1_700_000_000_000 + 20 * dayMs, ttfb: null, duration: 5 } })
      await store.insertBatch('demo', { spans: [middle, newest, oldest], childSpans: [] })
      expect((await store.recentSpans(2)).map((entry) => entry.id)).toEqual(['gap-newest', 'gap-middle'])
      expect((await store.recentSpans(10)).map((entry) => entry.id)).toEqual(['gap-newest', 'gap-middle', 'gap-oldest'])
      expect((await store.searchSpans({ before: newest.timing.start }, 1)).map((entry) => entry.id)).toEqual(['gap-middle'])
      await store.close()
    })

    it('replaces routes per app', async () => {
      const store = await createStore()
      await store.init()
      await store.replaceRoutes('demo', [{ method: 'GET', pattern: '/old' }])
      await store.replaceRoutes('demo', [{ method: 'GET', pattern: '/new', sourceFile: 'src/new.ts' }])
      await store.replaceRoutes('other', [{ method: 'POST', pattern: '/other' }])
      const routes = await store.listRoutes()
      expect(routes.some((r) => r.pattern === '/new' && r.appName === 'demo')).toEqual(true)
      expect(routes.some((r) => r.pattern === '/old')).toEqual(false)
      expect(routes.some((r) => r.pattern === '/other' && r.appName === 'other')).toEqual(true)
      await store.close()
    })

    it('computes route stats with percentiles and error counts', async () => {
      const store = await createStore()
      await store.init()
      const durations = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
      await store.insertBatch('demo', {
        spans: durations.map((duration, index) =>
          span({ id: `s${index}`, timing: { start: index, ttfb: null, duration }, statusCode: index === 9 ? 500 : 200 })
        ),
        childSpans: []
      })
      const stats = await store.routeStats()
      const entry = stats.find((s) => s.routePattern === '/users/:id' && s.method === 'GET')
      expect(entry?.count).toEqual(10)
      expect(entry?.errorCount).toEqual(1)
      expect((entry?.p50 ?? 0) <= (entry?.p95 ?? 0) && (entry?.p95 ?? 0) <= (entry?.p99 ?? 0)).toEqual(true)
      await store.close()
    })

    it('keeps the figures and recent spans of apps that share a route apart', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('victim', { spans: [span({ id: 'v1', timing: { start: 1, ttfb: null, duration: 10 } })], childSpans: [] })
      await store.insertBatch('intruder', {
        spans: Array.from({ length: 5 }, (unused, index) =>
          span({ id: `i${index}`, statusCode: 500, timing: { start: 2 + index, ttfb: null, duration: 9000 } })
        ),
        childSpans: []
      })
      const stats = await store.routeStats()
      expect(stats).toHaveLength(2)
      const { count, errorCount, p50, p95, p99 } = stats.find((entry) => entry.appName === 'victim') ?? {}
      expect({ count, errorCount, p50, p95, p99 }).toEqual({ count: 1, errorCount: 0, p50: 10, p95: 10, p99: 10 })
      const spansByApp = await store.recentSpansByApp(100)
      expect(spansByApp.get('victim')?.map((entry) => entry.id)).toEqual(['v1'])
      expect(spansByApp.get('intruder')?.map((entry) => entry.id)).toEqual(['i4', 'i3', 'i2', 'i1', 'i0'])
      await store.close()
    })

    it('does not let one app push the routes of another out of the figures', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('victim', { spans: [span({ id: 'v1', routePattern: '/quiet' })], childSpans: [] })
      await store.insertBatch('intruder', {
        spans: Array.from({ length: (routeStatsLimit + 1) * 2 }, (unused, index) =>
          span({ id: `i${index}`, routePattern: `/generated/${index >> 1}` })
        ),
        childSpans: []
      })
      const stats = await store.routeStats()
      expect(stats.filter((entry) => entry.appName === 'intruder')).toHaveLength(routeStatsLimit)
      expect(stats.some((entry) => entry.appName === 'victim' && entry.routePattern === '/quiet')).toEqual(true)
      await store.close()
    })

    it('persists and lists load runs newest first', async () => {
      const store = await createStore()
      await store.init()
      await store.insertLoadRun({ id: 'r1', name: 'smoke', startedAt: 1000, scenarioJson: '{}', resultJson: '{"p95":12}' })
      await store.insertLoadRun({ id: 'r2', name: 'soak', startedAt: 2000, scenarioJson: '{}', resultJson: '{}' })
      const list = await store.listLoadRuns()
      expect(list[0]?.id).toEqual('r2')
      const detail = await store.loadRunById('r1')
      expect(detail?.resultJson).toEqual('{"p95":12}')
      await store.close()
    })

    it('never lets one app replace a span of another app by reusing its id', async () => {
      const store = await createStore()
      await store.init()
      const owned = span({ id: 'shared-span', actualPath: '/billing/1' })
      await store.insertBatch('billing', { spans: [owned], childSpans: [] })
      const outcome = await store.insertBatch('intruder', {
        spans: [span({ id: 'shared-span', actualPath: '/forged', statusCode: 500, timing: { start: 2000, ttfb: null, duration: 1 } }), span({ id: 'own-span' })],
        childSpans: []
      })
      expect(outcome?.refusedSpanIds).toEqual(['shared-span'])
      expect((await store.insertBatch('billing', { spans: [owned], childSpans: [] }))?.refusedSpanIds).toEqual([])
      expect((await store.spanById('shared-span'))?.span).toEqual(owned)
      expect((await store.spanById('own-span'))?.span.id).toEqual('own-span')
      expect((await store.searchSpans({ appName: 'billing' }, 10)).map((entry) => entry.actualPath)).toEqual(['/billing/1'])
      const listed = (await store.recentSpans(10)).filter((entry) => entry.id === 'shared-span')
      expect(listed.map((entry) => entry.actualPath)).toEqual(['/billing/1'])
      await store.close()
    })

    it('never lets one app replace, move or add child spans of another app', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('billing', { spans: [span({ id: 'billing-parent' })], childSpans: [fetchChild('shared-child', 'billing-parent', 'http://bank')] })
      await store.insertBatch('intruder', {
        spans: [span({ id: 'intruder-parent' })],
        childSpans: [fetchChild('shared-child', 'intruder-parent', 'http://forged'), fetchChild('forged-child', 'billing-parent', 'http://forged')]
      })
      const billing = await store.spanById('billing-parent')
      expect(billing?.childSpans).toEqual([fetchChild('shared-child', 'billing-parent', 'http://bank')])
      const childrenByParent = await store.childSpansByParentIds(['billing-parent', 'intruder-parent'])
      expect(childrenByParent.get('billing-parent')).toEqual([fetchChild('shared-child', 'billing-parent', 'http://bank')])
      expect(childrenByParent.get('intruder-parent')).toEqual([fetchChild('shared-child', 'intruder-parent', 'http://forged')])
      await store.close()
    })

    it('shows the latest version once when an app sends a span and its children again', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('demo', { spans: [span({ id: 'resent', statusCode: 200 })], childSpans: [fetchChild('resent-child', 'resent')] })
      await store.insertBatch('demo', {
        spans: [span({ id: 'resent', statusCode: 503, timing: { start: 1500, ttfb: null, duration: 4 } })],
        childSpans: [fetchChild('resent-child', 'resent')]
      })
      expect((await store.spanById('resent'))?.span.statusCode).toEqual(503)
      expect((await store.spanById('resent'))?.childSpans).toHaveLength(1)
      expect((await store.recentSpans(10)).map((entry) => entry.statusCode)).toEqual([503])
      expect((await store.childSpansByParentIds(['resent', 'resent', 'resent'])).get('resent')).toHaveLength(1)
      await store.close()
    })

    it('caps the child spans of one parent across batches', async () => {
      const store = await createStore()
      await store.init()
      const parent = span({ id: 'crowded' })
      for (const batch of ['a', 'b', 'c']) {
        await store.insertBatch('demo', {
          spans: [parent],
          childSpans: Array.from({ length: 900 }, (unused, index) => fetchChild(`${batch}-${index}`, 'crowded', 'http://x', 1000 + index))
        })
      }
      await store.insertBatch('demo', { spans: [span({ id: 'quiet' })], childSpans: [fetchChild('quiet-child', 'quiet')] })
      expect((await store.spanById('crowded'))?.childSpans).toHaveLength(childSpanLimitPerParent)
      const childrenByParent = await store.childSpansByParentIds(['crowded', 'quiet'])
      expect(childrenByParent.get('crowded')).toHaveLength(childSpanLimitPerParent)
      expect(childIds(childrenByParent.get('quiet'))).toEqual(['quiet-child'])
      await store.close()
    })

    it('never returns child spans whose parent is gone', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('demo', { spans: [span({ id: 'cleared' })], childSpans: [fetchChild('early', 'cleared')] })
      await store.childSpansByParentIds(['cleared'])
      await store.clearSpans()
      await store.insertBatch('demo', { spans: [], childSpans: [fetchChild('late', 'cleared'), fetchChild('stray', 'never-seen')] })
      const childrenByParent = await store.childSpansByParentIds(['cleared', 'never-seen'])
      expect(childIds(childrenByParent.get('cleared'))).toEqual([])
      expect(childIds(childrenByParent.get('never-seen'))).toEqual([])
      await store.close()
    })

    it('limits route stats to the busiest routes', async () => {
      const store = await createStore()
      await store.init()
      await store.insertBatch('demo', {
        spans: [
          ...Array.from({ length: routeStatsLimit + 100 }, (unused, index) => span({ id: `route-${index}`, routePattern: `/generated/${index}` })),
          ...Array.from({ length: 5 }, (unused, index) => span({ id: `busy-${index}`, routePattern: '/busy' }))
        ],
        childSpans: []
      })
      const stats = await store.routeStats()
      expect(stats).toHaveLength(routeStatsLimit)
      expect(stats[0]?.routePattern).toEqual('/busy')
      await store.close()
    })

    it('looks up many long ids that need escaping', async () => {
      const store = await createStore()
      await store.init()
      const longIds = Array.from({ length: 1200 }, (unused, index) => `${'é&%\'"\\'.repeat(20)}${index}`.slice(-128))
      await store.insertBatch('demo', {
        spans: longIds.map((id, index) => span({ id, timing: { start: index, ttfb: null, duration: 1 } })),
        childSpans: longIds.map((id, index) => fetchChild(`child-${index}`, id))
      })
      const recent = await store.recentSpans(1200)
      expect(recent).toHaveLength(1200)
      const childrenByParent = await store.childSpansByParentIds(recent.map((entry) => entry.id))
      expect(childrenByParent.size).toEqual(1200)
      await store.close()
    })
  })
}
