import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCollector, type Collector } from '@apiscope/collector'
import type { RequestSpan } from '@apiscope/core'
import { HttpCollectorTransport, apiscopeHono } from '../src/index'

let collector: Collector | null = null

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  const activeCollector = collector
  collector = null
  await activeCollector?.close()
})

async function startCollector(): Promise<{ port: number; store: Collector['store'] }> {
  const created = createCollector({ dbPath: ':memory:', port: 0 })
  collector = created
  const { port } = await created.listen()
  return { port, store: created.store }
}

function buildApp(): Hono {
  const app = new Hono()
  return app
}

function addRoutes(app: Hono): void {
  app.get('/todos/:todoId', (c) => c.json({ todoId: c.req.param('todoId') }))
  app.get('/explode', () => {
    throw new TypeError('hono handler failed')
  })
  app.get('/missing', () => {
    throw new HTTPException(404, { message: 'todo not found' })
  })
}

async function onlySpan(store: Collector['store']): Promise<RequestSpan> {
  await vi.waitFor(async () => expect(await store.recentSpans(10)).toHaveLength(1), { timeout: 3000 })
  return (await store.recentSpans(10))[0]!
}

describe('apiscopeHono query string capture', () => {
  it('records the query string with sensitive values redacted', async () => {
    const { port, store } = await startCollector()
    const app = buildApp()
    const adapter = apiscopeHono(app, {
      appName: 'hono-demo',
      collectorUrl: `http://127.0.0.1:${port}`,
      additionalRedactedQueryParams: ['session']
    })
    addRoutes(app)
    await app.request('http://localhost/todos/9?filter=open&access_token=abc&session=s1#frag')
    await adapter.shutdown()
    const span = await onlySpan(store)
    expect(span.routePattern).toBe('/todos/:todoId')
    expect(span.actualPath).toBe('/todos/9?filter=open&access_token=[redacted]&session=[redacted]')
  })
})

describe('apiscopeHono errors', () => {
  it('records message, name and stack', async () => {
    const { port, store } = await startCollector()
    const app = buildApp()
    const adapter = apiscopeHono(app, { appName: 'hono-demo', collectorUrl: `http://127.0.0.1:${port}` })
    addRoutes(app)
    const response = await app.request('http://localhost/explode')
    expect(response.status).toBe(500)
    await adapter.shutdown()
    const span = await onlySpan(store)
    expect(span.error).toMatchObject({ message: 'hono handler failed', name: 'TypeError' })
    expect(span.error?.stack).toContain('TypeError: hono handler failed')
  })

  it('records the real status and no error for an HTTPException with a client status', async () => {
    const { port, store } = await startCollector()
    const app = buildApp()
    const adapter = apiscopeHono(app, { appName: 'hono-demo', collectorUrl: `http://127.0.0.1:${port}` })
    addRoutes(app)
    const response = await app.request('http://localhost/missing')
    expect(response.status).toBe(404)
    await adapter.shutdown()
    const span = await onlySpan(store)
    expect(span.statusCode).toBe(404)
    expect(span.error).toBeUndefined()
  })
})

describe('apiscopeHono onboarding', () => {
  it('reads APISCOPE_COLLECTOR_URL and converts a websocket url to http', async () => {
    const { port, store } = await startCollector()
    vi.stubEnv('APISCOPE_COLLECTOR_URL', `ws://127.0.0.1:${port}`)
    const app = buildApp()
    const adapter = apiscopeHono(app, { appName: 'hono-env' })
    addRoutes(app)
    await app.request('http://localhost/todos/1')
    await adapter.shutdown()
    const span = await onlySpan(store)
    expect(span.actualPath).toBe('/todos/1')
  })

  it('accepts a websocket url passed directly to the http transport', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 202 }))
    vi.stubGlobal('fetch', fetchSpy)
    const transport = new HttpCollectorTransport({
      collectorUrl: 'wss://collector.test/',
      app: { name: 'hono-demo', framework: 'hono', runtime: 'node' }
    })
    await transport.ensureHandshake([])
    expect(fetchSpy).toHaveBeenCalledWith('https://collector.test/ingest', expect.anything())
  })

  it('installs no middleware and sends nothing in production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const fetchSpy = vi.fn(async () => new Response(null, { status: 202 }))
    vi.stubGlobal('fetch', fetchSpy)
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const app = buildApp()
    const adapter = apiscopeHono(app, { appName: 'hono-prod', collectorUrl: 'http://127.0.0.1:1' })
    addRoutes(app)
    expect(app.routes.some((route) => route.method === 'ALL')).toBe(false)
    const response = await app.request('http://localhost/todos/5')
    expect(await response.json()).toEqual({ todoId: '5' })
    await adapter.shutdown()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(setIntervalSpy).not.toHaveBeenCalled()
  })

  it('is disabled by enabled false or APISCOPE_DISABLED and enabled in production by enabled true', async () => {
    const disabledApp = buildApp()
    apiscopeHono(disabledApp, { appName: 'off', enabled: false })
    expect(disabledApp.routes).toHaveLength(0)
    vi.stubEnv('APISCOPE_DISABLED', 'true')
    const envDisabledApp = buildApp()
    apiscopeHono(envDisabledApp, { appName: 'off', enabled: true })
    expect(envDisabledApp.routes).toHaveLength(0)
    vi.unstubAllEnvs()
    vi.stubEnv('NODE_ENV', 'production')
    const enabledApp = buildApp()
    const adapter = apiscopeHono(enabledApp, { appName: 'on', enabled: true, collectorUrl: 'http://127.0.0.1:1' })
    expect(enabledApp.routes.some((route) => route.method === 'ALL')).toBe(true)
    await adapter.shutdown()
  })

  it('keeps working without a process global, as on edge runtimes', async () => {
    vi.stubGlobal('process', undefined)
    const fetchSpy = vi.fn(async () => new Response(null, { status: 202 }))
    vi.stubGlobal('fetch', fetchSpy)
    const app = buildApp()
    const adapter = apiscopeHono(app, { appName: 'edge', mode: 'immediate' })
    addRoutes(app)
    const response = await app.request('http://localhost/todos/2')
    expect(response.status).toBe(200)
    await adapter.shutdown()
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledWith('http://127.0.0.1:4620/ingest', expect.anything()))
  })
})
