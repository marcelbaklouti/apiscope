import Fastify, { type FastifyInstance } from 'fastify'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCollector, type Collector } from '@apiscope/collector'
import { AdapterRuntime, CollectorTransport } from '@apiscope/adapter-node'
import type { RequestSpan } from '@apiscope/core'
import { apiscopeFastify } from '../src/index'

let collector: Collector | null = null
let app: FastifyInstance | null = null
let runtime: AdapterRuntime | null = null

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  const activeApp = app
  const activeRuntime = runtime
  const activeCollector = collector
  app = null
  runtime = null
  collector = null
  await activeApp?.close()
  await activeRuntime?.shutdown()
  await activeCollector?.close()
})

async function waitForAdapterConnection(collectorPort: number, appName: string): Promise<void> {
  await vi.waitFor(
    async () => {
      const apps = (await (await fetch(`http://127.0.0.1:${collectorPort}/api/apps`)).json()) as Array<{ name: string; connected: boolean }>
      expect(apps.some((app) => app.name === appName && app.connected)).toBe(true)
    },
    { timeout: 10000 }
  )
}

async function startStack(): Promise<{ baseUrl: string; store: Collector['store'] }> {
  const created = createCollector({ dbPath: ':memory:', port: 0 })
  collector = created
  const collectorAddress = await created.listen()
  const transport = new CollectorTransport({
    collectorUrl: `ws://127.0.0.1:${collectorAddress.port}`,
    app: { name: 'fastify-demo', framework: 'fastify', runtime: 'node', pid: process.pid }
  })
  runtime = new AdapterRuntime({ appName: 'fastify-demo', framework: 'fastify', transport })
  const instance = Fastify()
  app = instance
  await instance.register(apiscopeFastify, { appName: 'fastify-demo', runtime })
  instance.get('/items/:itemId', async (request) => ({ itemId: (request.params as { itemId: string }).itemId }))
  instance.get('/broken', async () => {
    throw new TypeError('kaputt')
  })
  instance.get('/missing', async () => {
    throw Object.assign(new Error('item not found'), { statusCode: 404 })
  })
  const baseUrl = await instance.listen({ port: 0, host: '127.0.0.1' })
  await waitForAdapterConnection(collectorAddress.port, 'fastify-demo')
  return { baseUrl, store: created.store }
}

async function onlySpan(store: Collector['store']): Promise<RequestSpan> {
  await vi.waitFor(async () => expect(await store.recentSpans(10)).toHaveLength(1), { timeout: 5000 })
  return (await store.recentSpans(10))[0]!
}

describe('apiscopeFastify query string capture', () => {
  it('records the query string with sensitive values redacted', async () => {
    const { baseUrl, store } = await startStack()
    await fetch(`${baseUrl}/items/7?sort=asc&api_key=k-123`)
    const span = await onlySpan(store)
    expect(span.routePattern).toBe('/items/:itemId')
    expect(span.actualPath).toBe('/items/7?sort=asc&api_key=[redacted]')
  })
})

describe('apiscopeFastify errors', () => {
  it('records message, name and stack', async () => {
    const { baseUrl, store } = await startStack()
    await fetch(`${baseUrl}/broken`)
    const span = await onlySpan(store)
    expect(span.error).toMatchObject({ message: 'kaputt', name: 'TypeError' })
    expect(span.error?.stack).toContain('TypeError: kaputt')
  })

  it('records no error for thrown client errors, like the other adapters', async () => {
    const { baseUrl, store } = await startStack()
    const response = await fetch(`${baseUrl}/missing`)
    expect(response.status).toBe(404)
    const span = await onlySpan(store)
    expect(span.statusCode).toBe(404)
    expect(span.error).toBeUndefined()
  })
})

describe('apiscopeFastify production gating', () => {
  it('registers no hooks and opens no connection in production', async () => {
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
    const instance = Fastify()
    app = instance
    const addHookSpy = vi.spyOn(instance, 'addHook')
    await instance.register(apiscopeFastify, {
      appName: 'fastify-prod',
      collectorUrl: `http://127.0.0.1:${probeAddress.port}`
    })
    instance.get('/ping', async () => ({ pong: true }))
    const baseUrl = await instance.listen({ port: 0, host: '127.0.0.1' })
    const response = await fetch(`${baseUrl}/ping`)
    expect(await response.json()).toEqual({ pong: true })
    expect(addHookSpy).not.toHaveBeenCalled()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(upgradeAttempts).toEqual([])
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  })
})
