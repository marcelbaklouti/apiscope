import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createCollector, type Collector } from '../src/index'

let collector: Collector | undefined

afterEach(async () => {
  await collector?.close()
  collector = undefined
})

interface RawResponse {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

function rawRequest(port: number, options: { method: string; path: string; headers?: Record<string, string>; body?: string }): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      { host: '127.0.0.1', port, method: options.method, path: options.path, headers: options.headers ?? {} },
      (incoming) => {
        const chunks: Buffer[] = []
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
        incoming.on('end', () =>
          resolve({ statusCode: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    outgoing.on('error', reject)
    if (options.body !== undefined) outgoing.write(options.body)
    outgoing.end()
  })
}

function rawRequestLine(port: number, requestLine: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1', () => {
      socket.write(`${requestLine}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
    })
    let received = ''
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8')
    })
    socket.on('end', () => resolve(received))
    socket.on('error', reject)
  })
}

function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { headers })
    socket.once('open', () => {
      socket.close()
      resolve(101)
    })
    socket.once('unexpected-response', (request, response) => resolve(response.statusCode ?? 0))
    socket.once('error', () => resolve(0))
  })
}

const validLoadRun = {
  scenario: {
    name: 'guard',
    baseUrl: 'http://127.0.0.1:9',
    targets: [{ method: 'GET', path: '/' }],
    model: { kind: 'open', phases: [{ durationMs: 100, rps: 1 }] }
  }
}

async function startCollector(): Promise<number> {
  collector = createCollector({ dbPath: ':memory:', port: 0 })
  const { port } = await collector.listen()
  return port
}

describe('request guard', () => {
  it('rejects a foreign Host header on a loopback bind', async () => {
    const port = await startCollector()
    const rebound = await rawRequest(port, { method: 'GET', path: '/api/spans', headers: { host: `evil.example:${port}` } })
    expect(rebound.statusCode).toBe(421)
    const loopback = await rawRequest(port, { method: 'GET', path: '/api/spans', headers: { host: `localhost:${port}` } })
    expect(loopback.statusCode).toBe(200)
    const ipv6 = await rawRequest(port, { method: 'GET', path: '/health', headers: { host: `[::1]:${port}` } })
    expect(ipv6.statusCode).toBe(200)
  })

  it('accepts configured allowed hosts', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, allowedHosts: ['apiscope.internal'] })
    const { port } = await collector.listen()
    const allowed = await rawRequest(port, { method: 'GET', path: '/health', headers: { host: `apiscope.internal:${port}` } })
    expect(allowed.statusCode).toBe(200)
  })

  it('sets security headers on every response', async () => {
    const port = await startCollector()
    const response = await rawRequest(port, { method: 'GET', path: '/health', headers: { host: `127.0.0.1:${port}` } })
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(response.headers['cross-origin-resource-policy']).toBe('same-origin')
    expect(response.headers['referrer-policy']).toBe('no-referrer')
  })

  it('refuses cross-site simple requests to state-changing api routes', async () => {
    const port = await startCollector()
    const textPlain = await rawRequest(port, {
      method: 'POST',
      path: '/api/load-runs',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'text/plain' },
      body: JSON.stringify(validLoadRun)
    })
    expect(textPlain.statusCode).toBe(415)
    const foreignOrigin = await rawRequest(port, {
      method: 'POST',
      path: '/api/load-runs',
      headers: { host: `127.0.0.1:${port}`, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify(validLoadRun)
    })
    expect(foreignOrigin.statusCode).toBe(403)
  })

  it('refuses browser-originated ingest', async () => {
    const port = await startCollector()
    const response = await rawRequest(port, {
      method: 'POST',
      path: '/ingest',
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'content-type': 'text/plain' },
      body: '{}'
    })
    expect(response.statusCode).toBe(403)
  })

  it('answers 413 for oversized bodies', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, maxBodyBytes: 1024 })
    const { port } = await collector.listen()
    const response = await rawRequest(port, {
      method: 'POST',
      path: '/ingest',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: 'x'.repeat(4096)
    })
    expect(response.statusCode).toBe(413)
  })

  it('survives malformed request targets and percent-encoding', async () => {
    const port = await startCollector()
    const malformedTarget = await rawRequestLine(port, 'GET http://[zz/ HTTP/1.1')
    expect(malformedTarget).toMatch(/^HTTP\/1\.1 400/)
    const malformedEncoding = await rawRequest(port, { method: 'GET', path: '/api/spans/%E0%A4%A', headers: { host: `127.0.0.1:${port}` } })
    expect(malformedEncoding.statusCode).toBe(400)
    const health = await rawRequest(port, { method: 'GET', path: '/health', headers: { host: `127.0.0.1:${port}` } })
    expect(health.statusCode).toBe(200)
  })

  it('refuses cross-site WebSocket upgrades', async () => {
    const port = await startCollector()
    expect(await upgradeStatus(`ws://127.0.0.1:${port}/ws/live`, { origin: 'https://evil.example' })).toBe(403)
    expect(await upgradeStatus(`ws://127.0.0.1:${port}/ws/live`, { origin: `http://127.0.0.1:${port}` })).toBe(101)
    expect(await upgradeStatus(`ws://127.0.0.1:${port}/ws/ingest`, { origin: `http://127.0.0.1:${port}` })).toBe(403)
    expect(await upgradeStatus(`ws://127.0.0.1:${port}/ws/ingest`, {})).toBe(101)
    expect(await upgradeStatus(`ws://127.0.0.1:${port}/ws/live`, { host: `evil.example:${port}` })).toBe(421)
  })
})
