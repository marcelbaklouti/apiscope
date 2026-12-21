import { afterEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { HttpCollectorTransport } from '../src/transport'
import { apiscopeHono } from '../src/index'

interface RecordedRequest {
  url: string
  headers: Headers
}

function stubFetch(): RecordedRequest[] {
  const recorded: RecordedRequest[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    recorded.push({ url: String(input), headers: new Headers(init?.headers) })
    return new Response(null, { status: 202 })
  })
  return recorded
}

const app = { name: 'hono-demo', framework: 'hono', runtime: 'edge' as const }
const emptyBatch = { spans: [], childSpans: [], droppedCount: 0 }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('HttpCollectorTransport ingest token', () => {
  it('sends the ingest token as a bearer authorization header on handshake and batch posts', async () => {
    const recorded = stubFetch()
    const transport = new HttpCollectorTransport({ collectorUrl: 'https://collector.test', app, ingestToken: 'option-token' })
    await transport.ensureHandshake([])
    await transport.sendBatch(emptyBatch)
    expect(recorded.map((request) => request.headers.get('authorization'))).toEqual(['Bearer option-token', 'Bearer option-token'])
    expect(recorded[1]?.headers.get('x-apiscope-app')).toBe('hono-demo')
  })

  it('falls back to APISCOPE_INGEST_TOKEN from the environment', async () => {
    vi.stubEnv('APISCOPE_INGEST_TOKEN', 'env-token')
    const recorded = stubFetch()
    const transport = new HttpCollectorTransport({ collectorUrl: 'https://collector.test', app })
    await transport.ensureHandshake([])
    await transport.sendBatch(emptyBatch)
    expect(recorded.map((request) => request.headers.get('authorization'))).toEqual(['Bearer env-token', 'Bearer env-token'])
  })

  it('prefers the explicit option over the environment variable', async () => {
    vi.stubEnv('APISCOPE_INGEST_TOKEN', 'env-token')
    const recorded = stubFetch()
    const transport = new HttpCollectorTransport({ collectorUrl: 'https://collector.test', app, ingestToken: 'option-token' })
    await transport.sendBatch(emptyBatch)
    expect(recorded[0]?.headers.get('authorization')).toBe('Bearer option-token')
  })

  it('sends no authorization header without a token', async () => {
    vi.stubEnv('APISCOPE_INGEST_TOKEN', '')
    const recorded = stubFetch()
    const transport = new HttpCollectorTransport({ collectorUrl: 'https://collector.test', app })
    await transport.ensureHandshake([])
    await transport.sendBatch(emptyBatch)
    expect(recorded.map((request) => request.headers.has('authorization'))).toEqual([false, false])
  })

  it('works when no process global exists, as on edge runtimes', async () => {
    vi.stubGlobal('process', undefined)
    const recorded = stubFetch()
    const transport = new HttpCollectorTransport({ collectorUrl: 'https://collector.test', app })
    await transport.sendBatch(emptyBatch)
    expect(recorded[0]?.headers.has('authorization')).toBe(false)
  })

  it('works when reading the environment throws, as on permission-restricted runtimes', async () => {
    vi.stubGlobal('process', {
      get env(): Record<string, string> {
        throw new Error('env access denied')
      }
    })
    const recorded = stubFetch()
    const transport = new HttpCollectorTransport({ collectorUrl: 'https://collector.test', app, ingestToken: 'option-token' })
    await transport.sendBatch(emptyBatch)
    expect(recorded[0]?.headers.get('authorization')).toBe('Bearer option-token')
  })

  it('never throws when the token is not a valid header value', async () => {
    stubFetch()
    const transport = new HttpCollectorTransport({ collectorUrl: 'https://collector.test', app, ingestToken: 'bad\ntoken' })
    await expect(transport.ensureHandshake([])).resolves.toBeUndefined()
    await expect(transport.sendBatch(emptyBatch)).resolves.toBeUndefined()
  })
})

describe('apiscopeHono ingest token', () => {
  it('forwards the ingestToken option to the transport it creates', async () => {
    const recorded = stubFetch()
    const honoApp = new Hono()
    const adapter = apiscopeHono(honoApp, {
      appName: 'hono-demo',
      collectorUrl: 'https://collector.test',
      mode: 'immediate',
      ingestToken: 'adapter-token'
    })
    honoApp.get('/ping', (c) => c.text('pong'))
    await honoApp.request('http://localhost/ping')
    await vi.waitFor(() => expect(recorded.length).toBeGreaterThanOrEqual(2))
    for (const request of recorded) expect(request.headers.get('authorization')).toBe('Bearer adapter-token')
    await adapter.shutdown()
  })
})
