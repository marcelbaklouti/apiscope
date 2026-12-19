import { channel } from 'node:diagnostics_channel'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import type { RequestSpan, SpanBatchPayload } from '@apiscope/core'
import { AdapterRuntime, createAdapterRuntime, subscribeUndici } from '../src/index'
import type { CollectorTransport } from '../src/transport'

function fakeTransport() {
  const batches: SpanBatchPayload[] = []
  const transport = {
    start: vi.fn(),
    setRoutes: vi.fn(),
    sendBatch: (batch: SpanBatchPayload) => batches.push(batch),
    stop: vi.fn(async () => {})
  } as unknown as CollectorTransport
  return { transport, batches }
}

function span(id: string): RequestSpan {
  return {
    id,
    traceId: 't',
    method: 'GET',
    routePattern: '/x',
    actualPath: '/x',
    statusCode: 200,
    timing: { start: 1, ttfb: null, duration: 1 },
    framework: 'express',
    runtime: 'node'
  }
}

async function startWebSocketServer() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  const connectionPaths: string[] = []
  server.on('connection', (socket, request) => connectionPaths.push(request.url ?? ''))
  return {
    port: address.port,
    connectionPaths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('AdapterRuntime production gating', () => {
  it('is enabled by default outside production', async () => {
    const { transport } = fakeTransport()
    const runtime = new AdapterRuntime({ appName: 'demo', framework: 'express', transport })
    expect(runtime.enabled).toBe(true)
    await runtime.shutdown()
  })

  it('is a complete no-op in production unless enabled', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const { transport, batches } = fakeTransport()
    const runtime = new AdapterRuntime({ appName: 'demo', framework: 'express', transport })
    expect(runtime.enabled).toBe(false)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    runtime.start()
    runtime.setRoutes([{ method: 'GET', pattern: '/x' }])
    runtime.recordSpan(span('a'))
    await runtime.shutdown()
    expect(transport.start).not.toHaveBeenCalled()
    expect(transport.setRoutes).not.toHaveBeenCalled()
    expect(batches).toEqual([])
    expect(runtime.runWithSpan(runtime.newIds(), () => 'result')).toBe('result')
  })

  it('never opens a collector connection when disabled', async () => {
    vi.stubEnv('APISCOPE_DISABLED', 'true')
    const server = await startWebSocketServer()
    const runtime = new AdapterRuntime({
      appName: 'demo',
      framework: 'express',
      collectorUrl: `ws://127.0.0.1:${server.port}`,
      enabled: true
    })
    runtime.start()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(server.connectionPaths).toEqual([])
    await runtime.shutdown()
    await server.close()
  })

  it('runs in production when enabled explicitly or via APISCOPE_ENABLED', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const explicit = new AdapterRuntime({ appName: 'demo', framework: 'express', enabled: true, transport: fakeTransport().transport })
    expect(explicit.enabled).toBe(true)
    vi.stubEnv('APISCOPE_ENABLED', 'true')
    const fromEnvironment = new AdapterRuntime({ appName: 'demo', framework: 'express', transport: fakeTransport().transport })
    expect(fromEnvironment.enabled).toBe(true)
    await explicit.shutdown()
    await fromEnvironment.shutdown()
  })

  it('does not subscribe undici channels for a disabled runtime', async () => {
    const runtime = new AdapterRuntime({ appName: 'demo', framework: 'express', enabled: false })
    const hadSubscribers = channel('undici:request:create').hasSubscribers
    const unsubscribe = subscribeUndici(runtime)
    expect(channel('undici:request:create').hasSubscribers).toBe(hadSubscribers)
    unsubscribe()
    await runtime.shutdown()
  })
})

describe('AdapterRuntime collector url resolution', () => {
  it('reads APISCOPE_COLLECTOR_URL and converts http to ws', async () => {
    const server = await startWebSocketServer()
    vi.stubEnv('APISCOPE_COLLECTOR_URL', `http://127.0.0.1:${server.port}`)
    const runtime = new AdapterRuntime({ appName: 'demo', framework: 'express' })
    runtime.start()
    await vi.waitFor(() => expect(server.connectionPaths).toEqual(['/ws/ingest']))
    await runtime.shutdown()
    await server.close()
  })
})

describe('AdapterRuntime capturePath', () => {
  it('keeps the query string with sensitive values redacted', async () => {
    const runtime = new AdapterRuntime({
      appName: 'demo',
      framework: 'express',
      transport: fakeTransport().transport,
      additionalRedactedQueryParams: ['session']
    })
    expect(runtime.capturePath('/search?q=shoes&page=2')).toBe('/search?q=shoes&page=2')
    expect(runtime.capturePath('/login?token=abc&session=s1&next=/home')).toBe(
      '/login?token=[redacted]&session=[redacted]&next=/home'
    )
    await runtime.shutdown()
  })
})

describe('createAdapterRuntime', () => {
  it('returns the injected runtime', async () => {
    const injected = new AdapterRuntime({ appName: 'demo', framework: 'express', transport: fakeTransport().transport })
    expect(createAdapterRuntime('express', { appName: 'demo', runtime: injected })).toBe(injected)
    await injected.shutdown()
  })

  it('returns a disabled runtime when enabled is false even with an injected runtime', async () => {
    const injected = new AdapterRuntime({ appName: 'demo', framework: 'express', transport: fakeTransport().transport })
    const runtime = createAdapterRuntime('express', { appName: 'demo', runtime: injected, enabled: false })
    expect(runtime).not.toBe(injected)
    expect(runtime.enabled).toBe(false)
    await injected.shutdown()
  })

  it('builds a runtime from adapter options', async () => {
    const runtime = createAdapterRuntime('fastify', { appName: 'demo', capture: 'none', enabled: false })
    expect(runtime.enabled).toBe(false)
    expect(runtime.capturePayload({ a: 'b' }, undefined)).toBeUndefined()
  })
})
