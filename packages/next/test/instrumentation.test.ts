import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestSpan, RouteRegistryEntry } from '@apiscope/core'
import { AdapterRuntime } from '@apiscope/adapter-node'
import type { CollectorTransport } from '@apiscope/adapter-node'
import { watchRoutes, withApiscope } from '../src/index'

function writeFixture(root: string, relativePath: string, content: string): void {
  const filePath = join(root, relativePath)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

let server: Server | null = null

afterEach(async () => {
  const activeServer = server
  server = null
  if (activeServer !== null) {
    activeServer.closeAllConnections()
    await new Promise<void>((resolve) => activeServer.close(() => resolve()))
  }
})

async function startServer(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>): Promise<string> {
  const created = createServer((request, response) => void handler(request, response))
  server = created
  await new Promise<void>((resolve) => created.listen(0, '127.0.0.1', resolve))
  const address = created.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}`
}

function runtimeWithSinks(runtimeOptions: { enabled?: boolean } = {}) {
  const spans: RequestSpan[] = []
  const routePushes: RouteRegistryEntry[][] = []
  const transport = {
    start: vi.fn(),
    setRoutes: (routes: RouteRegistryEntry[]) => routePushes.push(routes),
    sendBatch: vi.fn(),
    stop: vi.fn(async () => {})
  } as unknown as CollectorTransport
  const runtime = new AdapterRuntime({ appName: 'next-demo', framework: 'next', transport, ...runtimeOptions })
  const originalRecord = runtime.recordSpan.bind(runtime)
  runtime.recordSpan = (span) => {
    spans.push(span)
    originalRecord(span)
  }
  return { runtime, spans, routePushes }
}

describe('withApiscope', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('registers routes on register', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'apiscope-next-app-'))
    writeFixture(projectDir, 'app/api/users/[id]/route.ts', 'export async function GET() {}')
    const { runtime, routePushes } = runtimeWithSinks()
    const adapter = withApiscope({ appName: 'next-demo', projectDir, runtime })
    await adapter.register()
    expect(routePushes[0]).toContainEqual({
      method: 'GET',
      pattern: '/api/users/:id',
      sourceFile: 'app/api/users/[id]/route.ts'
    })
    await adapter.shutdown()
    await runtime.shutdown()
  })

  it('merges onRequestError into the matching request span instead of a separate span', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'apiscope-next-app-'))
    writeFixture(projectDir, 'app/api/users/[id]/route.ts', 'export async function GET() {}')
    const { runtime, spans } = runtimeWithSinks()
    const adapter = withApiscope({ appName: 'next-demo', projectDir, runtime })
    await adapter.register()
    const baseUrl = await startServer(async (request, response) => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      await adapter.onRequestError(
        Object.assign(new TypeError('render failed'), { digest: 'DIGEST_1' }),
        { path: request.url ?? '/', method: request.method ?? 'GET', headers: {} },
        { routerKind: 'App Router', routePath: '/app/api/users/[id]', routeType: 'route' }
      )
      response.writeHead(500)
      response.end('failed')
    })
    const response = await fetch(`${baseUrl}/api/users/7?tab=profile`)
    expect(response.status).toBe(500)
    await vi.waitFor(() => expect(spans).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(spans).toHaveLength(1)
    const span = spans[0]!
    expect(span).toMatchObject({
      routePattern: '/api/users/:id',
      actualPath: '/api/users/7?tab=profile',
      statusCode: 500,
      error: { message: 'render failed', name: 'TypeError', digest: 'DIGEST_1' }
    })
    expect(span.error?.stack).toContain('render failed')
    expect(span.timing.duration).toBeGreaterThan(10)
    await adapter.shutdown()
    await runtime.shutdown()
  })

  it('never records a span for an error that matches no request', async () => {
    const { runtime, spans } = runtimeWithSinks()
    const adapter = withApiscope({ appName: 'next-demo', projectDir: tmpdir(), runtime })
    await adapter.register()
    await adapter.onRequestError(new Error('orphan'), { path: '/api/nowhere', method: 'GET', headers: {} }, {})
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(spans).toHaveLength(0)
    await adapter.shutdown()
    await runtime.shutdown()
  })

  it('stays inert in production unless enabled', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const projectDir = mkdtempSync(join(tmpdir(), 'apiscope-next-app-'))
    writeFixture(projectDir, 'app/api/users/[id]/route.ts', 'export async function GET() {}')
    const inert = withApiscope({ appName: 'next-demo', projectDir })
    await inert.register()
    await expect(inert.onRequestError(new Error('x'), { path: '/', method: 'GET', headers: {} }, {})).resolves.toBeUndefined()
    const { runtime, routePushes } = runtimeWithSinks()
    expect(runtime.enabled).toBe(false)
    const injected = withApiscope({ appName: 'next-demo', projectDir, runtime })
    await injected.register()
    expect(routePushes).toHaveLength(0)
    await inert.shutdown()
    await injected.shutdown()
  })

  it('runs in production when enabled is true', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const projectDir = mkdtempSync(join(tmpdir(), 'apiscope-next-app-'))
    writeFixture(projectDir, 'app/api/users/[id]/route.ts', 'export async function GET() {}')
    const { runtime, routePushes } = runtimeWithSinks({ enabled: true })
    const adapter = withApiscope({ appName: 'next-demo', projectDir, runtime })
    await adapter.register()
    expect(routePushes).toHaveLength(1)
    await adapter.shutdown()
    await runtime.shutdown()
  })

  it('is disabled by the enabled false option', async () => {
    const { runtime, routePushes } = runtimeWithSinks()
    const adapter = withApiscope({ appName: 'next-demo', projectDir: tmpdir(), runtime, enabled: false })
    await adapter.register()
    expect(routePushes).toHaveLength(0)
    await adapter.shutdown()
    await runtime.shutdown()
  })

  it('does nothing outside the nodejs runtime', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge')
    const { runtime, routePushes } = runtimeWithSinks()
    const adapter = withApiscope({ appName: 'next-demo', projectDir: tmpdir(), runtime })
    await adapter.register()
    expect(routePushes).toHaveLength(0)
    await runtime.shutdown()
  })
})

describe('watchRoutes', () => {
  it('debounces change notifications', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'apiscope-next-watch-'))
    mkdirSync(join(projectDir, 'app'), { recursive: true })
    const onChange = vi.fn()
    const stop = watchRoutes(projectDir, onChange)
    writeFixture(projectDir, 'app/api/one/route.ts', 'export function GET() {}')
    writeFixture(projectDir, 'app/api/two/route.ts', 'export function GET() {}')
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled(), { timeout: 3000 })
    expect(onChange.mock.calls.length).toBeLessThanOrEqual(2)
    stop()
  })
})
