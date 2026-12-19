import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestSpan } from '@apiscope/core'
import { createCollector, type Collector } from '../src/index'

let collector: Collector | undefined
let target: Server | undefined

afterEach(async () => {
  await collector?.close()
  collector = undefined
  if (target?.listening) await new Promise<void>((resolve) => target!.close(() => resolve()))
})

interface ReceivedRequest {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: string
}

async function startTarget(received: ReceivedRequest[]): Promise<string> {
  target = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      received.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks).toString('utf8') })
      response.writeHead(201, { 'content-type': 'application/json', 'x-served-by': 'target' })
      response.end('{"created":true}')
    })
  })
  await new Promise<void>((resolve) => target!.listen(0, '127.0.0.1', resolve))
  const address = target.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}`
}

const capturedSpan: RequestSpan = {
  id: 'replay-me',
  traceId: 't',
  method: 'POST',
  routePattern: '/orders',
  actualPath: '/orders?source=web',
  statusCode: 201,
  timing: { start: 1, ttfb: null, duration: 4 },
  framework: 'express',
  runtime: 'node',
  request: {
    headers: { 'content-type': 'application/json', authorization: '[redacted]', 'content-length': '11', host: 'localhost:3000', 'x-tenant': 'acme' },
    body: '{"qty":2}'
  } as never
}

async function replay(port: number, spanId: string, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/spans/${spanId}/replay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
}

describe('span replay', () => {
  it('sends the captured request again and returns the response', async () => {
    const received: ReceivedRequest[] = []
    const baseUrl = await startTarget(received)
    const runningCollector = createCollector({ dbPath: ':memory:', port: 0 })
    collector = runningCollector
    const { port } = await runningCollector.listen()
    await runningCollector.store.insertBatch('shop', { spans: [capturedSpan], childSpans: [] })
    const response = await replay(port, 'replay-me', { baseUrl })
    expect(response.status).toBe(200)
    const result = (await response.json()) as { statusCode: number; headers: Record<string, string>; body: string; durationMs: number }
    expect(result.statusCode).toBe(201)
    expect(result.headers['x-served-by']).toBe('target')
    expect(result.body).toBe('{"created":true}')
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(received).toHaveLength(1)
    expect(received[0]?.method).toBe('POST')
    expect(received[0]?.url).toBe('/orders?source=web')
    expect(received[0]?.body).toBe('{"qty":2}')
    expect(received[0]?.headers['x-tenant']).toBe('acme')
    expect(received[0]?.headers.authorization).toBeUndefined()
    expect(received[0]?.headers['apiscope-replay-of']).toBe('replay-me')
  })

  it('refuses non-local targets and unknown spans', async () => {
    const runningCollector = createCollector({ dbPath: ':memory:', port: 0 })
    collector = runningCollector
    const { port } = await runningCollector.listen()
    await runningCollector.store.insertBatch('shop', { spans: [capturedSpan], childSpans: [] })
    expect((await replay(port, 'replay-me', { baseUrl: 'http://169.254.169.254' })).status).toBe(400)
    expect((await replay(port, 'replay-me', { baseUrl: 'file:///etc/passwd' })).status).toBe(400)
    expect((await replay(port, 'missing', { baseUrl: 'http://127.0.0.1:9' })).status).toBe(404)
    await runningCollector.store.insertBatch('shop', { spans: [{ ...capturedSpan, id: 'escape', actualPath: '//evil.example/steal' }], childSpans: [] })
    expect((await replay(port, 'escape', { baseUrl: 'http://127.0.0.1:9' })).status).toBe(400)
  })
})
