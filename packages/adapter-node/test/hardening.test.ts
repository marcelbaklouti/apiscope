import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { PROTOCOL_VERSION, type ChildSpan } from '@apiscope/core'
import { AdapterRuntime } from '../src/runtime'
import { CollectorTransport } from '../src/transport'
import { subscribeUndici } from '../src/undici'

const app = { name: 'demo', framework: 'express', runtime: 'node' as const }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('outbound url redaction', () => {
  it('applies the configured query parameter names to fetch child spans', async () => {
    const upstream = createServer((_request, response) => response.end('ok'))
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const { port } = upstream.address() as { port: number }
    const runtime = new AdapterRuntime({ appName: 'demo', framework: 'express', additionalRedactedQueryParams: ['partner'] })
    const recorded: ChildSpan[] = []
    vi.spyOn(runtime, 'recordChildSpan').mockImplementation((childSpan) => void recorded.push(childSpan))
    const unsubscribe = subscribeUndici(runtime)
    await runtime.runWithSpan({ traceId: 't', spanId: 's' }, async () => {
      await (await fetch(`http://127.0.0.1:${port}/a?partner=one&X-Amz-Signature=two&page=3`)).text()
    })
    await vi.waitFor(() => expect(recorded).toHaveLength(1))
    unsubscribe()
    await runtime.shutdown()
    await new Promise((resolve) => upstream.close(resolve))
    expect(recorded[0]).toMatchObject({ url: `http://127.0.0.1:${port}/a?partner=[redacted]&X-Amz-Signature=[redacted]&page=3` })
  })

  it('applies the configured query parameter names to header values', async () => {
    const runtime = new AdapterRuntime({ appName: 'demo', framework: 'express', additionalRedactedQueryParams: ['partner'] })
    expect(runtime.capturePayload({ referer: '/a?partner=one' }, undefined)?.headers['referer']).toBe('/a?partner=[redacted]')
    await runtime.shutdown()
  })

  it('ignores an oversized load run header', async () => {
    const runtime = new AdapterRuntime({ appName: 'demo', framework: 'express' })
    expect(runtime.openSpanContext({ 'apiscope-load-run': 'x'.repeat(5000) }).loadRunId).toBeUndefined()
    await runtime.shutdown()
  })
})

describe('insecure transport', () => {
  function startedSocket(options: { ingestToken?: string; allowInsecureTransport?: boolean }, url = 'ws://collector.invalid:4620'): unknown {
    const transport = new CollectorTransport({ collectorUrl: url, app, ...options })
    transport.start()
    const { socket } = transport as unknown as { socket: unknown }
    void transport.stop()
    return socket
  }

  it('refuses to send the ingest token over plaintext to a remote collector', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(startedSocket({ ingestToken: 'secret-token' })).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0])).not.toContain('secret-token')
  })

  it('connects when plaintext is allowed, encrypted, local or without a token', () => {
    expect(startedSocket({ ingestToken: 't', allowInsecureTransport: true })).not.toBeNull()
    expect(startedSocket({ ingestToken: 't' }, 'wss://collector.invalid')).not.toBeNull()
    expect(startedSocket({ ingestToken: 't' }, 'ws://127.0.0.1:1')).not.toBeNull()
    expect(startedSocket({})).not.toBeNull()
    vi.stubEnv('APISCOPE_ALLOW_INSECURE_TRANSPORT', 'true')
    expect(startedSocket({ ingestToken: 't' })).not.toBeNull()
  })
})

describe('profile requests', () => {
  it('captures one profile at a time', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise((resolve) => server.once('listening', resolve))
    const results: Array<{ requestId: string; ok: boolean }> = []
    server.on('connection', (socket) => {
      socket.on('message', (data) => {
        const message = JSON.parse(String(data)) as { type: string; requestId: string; ok: boolean }
        if (message.type === 'profile-result') results.push({ requestId: message.requestId, ok: message.ok })
      })
      for (const requestId of ['first', 'second']) {
        socket.send(JSON.stringify({ type: 'profile-request', protocolVersion: PROTOCOL_VERSION, requestId, durationMs: 200 }))
      }
    })
    const { port } = server.address() as { port: number }
    const transport = new CollectorTransport({ collectorUrl: `ws://127.0.0.1:${port}`, app })
    transport.start()
    await vi.waitFor(() => expect(results).toHaveLength(2), { timeout: 10_000 })
    await transport.stop()
    server.close()
    expect(results).toEqual([{ requestId: 'second', ok: false }, { requestId: 'first', ok: true }])
  })
})
