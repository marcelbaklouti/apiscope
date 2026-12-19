import express, { type ErrorRequestHandler } from 'express'
import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCollector, type Collector } from '@apiscope/collector'
import { AdapterRuntime, CollectorTransport } from '@apiscope/adapter-node'
import type { RequestSpan } from '@apiscope/core'
import { apiscopeErrorHandler, apiscopeExpress } from '../src/index'

let collector: Collector | null = null
let appServer: Server | null = null
let runtime: AdapterRuntime | null = null

afterEach(async () => {
  vi.unstubAllEnvs()
  const activeRuntime = runtime
  const activeServer = appServer
  const activeCollector = collector
  runtime = null
  appServer = null
  collector = null
  await activeRuntime?.shutdown()
  if (activeServer !== null) {
    activeServer.closeAllConnections()
    await new Promise<void>((resolve) => activeServer.close(() => resolve()))
  }
  await activeCollector?.close()
})

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app)
  appServer = server
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}`
}

async function waitForAdapterConnection(collectorPort: number, appName: string): Promise<void> {
  await vi.waitFor(
    async () => {
      const apps = (await (await fetch(`http://127.0.0.1:${collectorPort}/api/apps`)).json()) as Array<{ name: string; connected: boolean }>
      expect(apps.some((app) => app.name === appName && app.connected)).toBe(true)
    },
    { timeout: 10000 }
  )
}

async function startCollector(): Promise<{ port: number; store: Collector['store'] }> {
  const created = createCollector({ dbPath: ':memory:', port: 0 })
  collector = created
  const address = await created.listen()
  return { port: address.port, store: created.store }
}

function buildApp(adapterRuntime: AdapterRuntime, customErrorHandler?: ErrorRequestHandler): express.Express {
  const app = express()
  app.use(apiscopeExpress({ appName: 'express-demo', runtime: adapterRuntime }))
  app.get('/users/:id', (request, response) => response.json({ id: request.params.id }))
  app.get('/fail', () => {
    throw new TypeError('handler exploded')
  })
  app.get('/reject', async () => {
    await Promise.resolve()
    throw new RangeError('async rejection')
  })
  app.get('/not-found-error', () => {
    throw Object.assign(new Error('no such thing'), { status: 404 })
  })
  app.use(apiscopeErrorHandler())
  if (customErrorHandler !== undefined) app.use(customErrorHandler)
  return app
}

async function stackWithCollector(customErrorHandler?: ErrorRequestHandler) {
  const started = await startCollector()
  const transport = new CollectorTransport({
    collectorUrl: `ws://127.0.0.1:${started.port}`,
    app: { name: 'express-demo', framework: 'express', runtime: 'node', pid: process.pid }
  })
  runtime = new AdapterRuntime({ appName: 'express-demo', framework: 'express', transport })
  const baseUrl = await listen(buildApp(runtime, customErrorHandler))
  await waitForAdapterConnection(started.port, 'express-demo')
  return { baseUrl, store: started.store }
}

async function onlySpan(store: Collector['store']): Promise<RequestSpan> {
  await vi.waitFor(async () => expect(await store.recentSpans(10)).toHaveLength(1), { timeout: 3000 })
  return (await store.recentSpans(10))[0]!
}

describe('apiscopeExpress query string capture', () => {
  it('records the query string in actualPath with sensitive values redacted', async () => {
    const { baseUrl, store } = await stackWithCollector()
    await fetch(`${baseUrl}/users/42?expand=orders&token=abc123`)
    const span = await onlySpan(store)
    expect(span.routePattern).toBe('/users/:id')
    expect(span.actualPath).toBe('/users/42?expand=orders&token=[redacted]')
  })
})

describe('apiscopeErrorHandler', () => {
  it('records message, name and stack of a thrown error on the request span', async () => {
    const { baseUrl, store } = await stackWithCollector()
    const response = await fetch(`${baseUrl}/fail`)
    expect(response.status).toBe(500)
    const span = await onlySpan(store)
    expect(span.statusCode).toBe(500)
    expect(span.error?.message).toBe('handler exploded')
    expect(span.error?.name).toBe('TypeError')
    expect(span.error?.stack).toContain('TypeError: handler exploded')
  })

  it('records rejected async handlers', async () => {
    const { baseUrl, store } = await stackWithCollector()
    await fetch(`${baseUrl}/reject`)
    const span = await onlySpan(store)
    expect(span.error).toMatchObject({ message: 'async rejection', name: 'RangeError' })
  })

  it('leaves the host error handling unchanged', async () => {
    const hostHandler: ErrorRequestHandler = (error: Error, request, response, next) => {
      void next
      response.status(503).json({ handledBy: 'host', message: error.message })
    }
    const { baseUrl, store } = await stackWithCollector(hostHandler)
    const response = await fetch(`${baseUrl}/fail`)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ handledBy: 'host', message: 'handler exploded' })
    const span = await onlySpan(store)
    expect(span.statusCode).toBe(503)
    expect(span.error?.message).toBe('handler exploded')
  })

  it('does not mark responses below 500 as errors', async () => {
    const { baseUrl, store } = await stackWithCollector()
    const response = await fetch(`${baseUrl}/not-found-error`)
    expect(response.status).toBe(404)
    const span = await onlySpan(store)
    expect(span.statusCode).toBe(404)
    expect(span.error).toBeUndefined()
  })

  it('passes errors through when the request is not tracked', async () => {
    const app = express()
    app.get('/fail', () => {
      throw new Error('untracked')
    })
    app.use(apiscopeErrorHandler())
    const baseUrl = await listen(app)
    const response = await fetch(`${baseUrl}/fail`)
    expect(response.status).toBe(500)
  })
})

describe('apiscopeExpress onboarding', () => {
  it('reads the collector url from APISCOPE_COLLECTOR_URL in its http form', async () => {
    const started = await startCollector()
    vi.stubEnv('APISCOPE_COLLECTOR_URL', `http://127.0.0.1:${started.port}`)
    runtime = new AdapterRuntime({ appName: 'express-env', framework: 'express' })
    const app = express()
    app.use(apiscopeExpress({ appName: 'express-env', runtime }))
    app.get('/ping', (request, response) => response.send('pong'))
    const baseUrl = await listen(app)
    await vi.waitFor(
      async () => {
        await fetch(`${baseUrl}/ping`)
        expect((await started.store.recentSpans(10)).length).toBeGreaterThan(0)
      },
      { timeout: 4000, interval: 200 }
    )
  })

  it('is a pass-through in production without touching the response', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const upgradeAttempts: string[] = []
    const probe = createServer()
    probe.on('upgrade', (request, socket) => {
      upgradeAttempts.push(request.url ?? '')
      socket.destroy()
    })
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const probeAddress = probe.address()
    if (probeAddress === null || typeof probeAddress === 'string') throw new Error('no address')
    const app = express()
    app.use(apiscopeExpress({ appName: 'express-prod', collectorUrl: `ws://127.0.0.1:${probeAddress.port}` }))
    app.get('/state', (request, response) => {
      response.json({ patched: Object.prototype.hasOwnProperty.call(response, 'writeHead') })
    })
    app.get('/fail', () => {
      throw new Error('prod failure')
    })
    app.use(apiscopeErrorHandler())
    const baseUrl = await listen(app)
    const stateResponse = await fetch(`${baseUrl}/state`)
    expect(await stateResponse.json()).toEqual({ patched: false })
    expect((await fetch(`${baseUrl}/fail`)).status).toBe(500)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(upgradeAttempts).toEqual([])
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  })

  it('is disabled by enabled false', async () => {
    const app = express()
    app.use(apiscopeExpress({ appName: 'express-off', enabled: false }))
    app.get('/state', (request, response) => {
      response.json({ patched: Object.prototype.hasOwnProperty.call(response, 'writeHead') })
    })
    const baseUrl = await listen(app)
    expect(await (await fetch(`${baseUrl}/state`)).json()).toEqual({ patched: false })
  })
})
