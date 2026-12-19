import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createCollectorClient } from '../src/client'

let server: Server | undefined

afterEach(async () => {
  const running = server
  server = undefined
  if (running !== undefined) await new Promise<void>((resolve) => running.close(() => resolve()))
})

async function startRecordingServer(): Promise<{ baseUrl: string; received: IncomingHttpHeaders[] }> {
  const received: IncomingHttpHeaders[] = []
  const recordingServer = createServer((request, response) => {
    received.push(request.headers)
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(request.url?.startsWith('/api/load-runs') && request.method === 'POST' ? '{"runId":"r"}' : '[]')
    })
  })
  server = recordingServer
  await new Promise<void>((resolve) => recordingServer.listen(0, '127.0.0.1', resolve))
  const address = recordingServer.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return { baseUrl: `http://127.0.0.1:${address.port}`, received }
}

describe('createCollectorClient authentication', () => {
  it('sends the configured token as a bearer authorization header on every request', async () => {
    const { baseUrl, received } = await startRecordingServer()
    const client = createCollectorClient(baseUrl, { token: 'collector-token' })
    await client.listRoutes()
    await client.querySpans({ limit: 5 })
    await client.startLoadRun({ scenario: {} })
    expect(received.map((headers) => headers.authorization)).toEqual([
      'Bearer collector-token',
      'Bearer collector-token',
      'Bearer collector-token'
    ])
    expect(received[2]?.['content-type']).toBe('application/json')
  })

  it('sends additional configured headers', async () => {
    const { baseUrl, received } = await startRecordingServer()
    const client = createCollectorClient(baseUrl, { headers: { cookie: 'apiscope_session=abc' } })
    await client.listRoutes()
    expect(received[0]?.cookie).toBe('apiscope_session=abc')
    expect(received[0]?.authorization).toBeUndefined()
  })

  it('sends no authorization header by default', async () => {
    const { baseUrl, received } = await startRecordingServer()
    await createCollectorClient(baseUrl).listRoutes()
    expect(received[0]?.authorization).toBeUndefined()
  })
})
