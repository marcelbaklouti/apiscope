import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { PROTOCOL_VERSION } from '@apiscope/core'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { createServer } from 'node:net'
import { CollectorTransport } from '../src/transport'

interface ReceivedMessage {
  type: string
  [key: string]: unknown
}

async function createFakeCollector() {
  const received: ReceivedMessage[] = []
  const upgradeAuthorizations: Array<string | undefined> = []
  const waiters: Array<() => void> = []
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  server.on('connection', (socket, request) => {
    upgradeAuthorizations.push(request.headers.authorization)
    socket.on('message', (data) => {
      received.push(JSON.parse(String(data)) as ReceivedMessage)
      socket.send(JSON.stringify({ accepted: true }))
      for (const waiter of waiters.splice(0)) waiter()
    })
  })
  return {
    server,
    received,
    upgradeAuthorizations,
    url() {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('no address')
      return `ws://127.0.0.1:${address.port}`
    },
    waitForMessages(count: number) {
      return new Promise<void>((resolve) => {
        const check = () => {
          if (received.length >= count) resolve()
          else waiters.push(check)
        }
        check()
      })
    },
    close() {
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

const app = { name: 'demo', framework: 'express', runtime: 'node' as const }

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

function childSpan(id: string, parentSpanId: string): ChildSpan {
  return {
    id,
    parentSpanId,
    traceId: 't',
    kind: 'fetch',
    url: 'http://upstream.test/',
    method: 'GET',
    statusCode: 200,
    timing: { start: 1, ttfb: null, duration: 1 }
  }
}

function spanIds(message: ReceivedMessage | undefined): string[] {
  return ((message?.['spans'] ?? []) as RequestSpan[]).map((entry) => entry.id)
}

function findUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('no address'))
        return
      }
      probe.close(() => resolve(address.port))
    })
  })
}

let transport: CollectorTransport
let fake: Awaited<ReturnType<typeof createFakeCollector>>

afterEach(async () => {
  vi.unstubAllEnvs()
  await transport.stop()
  await fake.close()
})

describe('CollectorTransport', () => {
  it('sends handshake with routes on connect and registry updates afterwards', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app })
    transport.setRoutes([{ method: 'GET', pattern: '/x' }])
    transport.start()
    await fake.waitForMessages(1)
    expect(fake.received[0]).toEqual({
      type: 'handshake',
      protocolVersion: PROTOCOL_VERSION,
      app,
      routes: [{ method: 'GET', pattern: '/x' }]
    })
    transport.setRoutes([{ method: 'GET', pattern: '/y' }])
    await fake.waitForMessages(2)
    expect(fake.received[1]).toEqual({
      type: 'registry-update',
      protocolVersion: PROTOCOL_VERSION,
      routes: [{ method: 'GET', pattern: '/y' }]
    })
  })

  it('delivers batches when connected', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app })
    transport.start()
    await fake.waitForMessages(1)
    transport.sendBatch({ spans: [span('a')], childSpans: [], droppedCount: 0 })
    await fake.waitForMessages(2)
    expect(fake.received[1]?.type).toBe('span-batch')
    expect((fake.received[1] as unknown as { spans: RequestSpan[] }).spans[0]?.id).toBe('a')
  })

  it('delivers batches recorded before the socket opens after the handshake, in order', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, reconnectDelayMs: 50 })
    transport.sendBatch({ spans: [span('before-start')], childSpans: [], droppedCount: 0 })
    transport.start()
    transport.sendBatch({ spans: [span('while-connecting')], childSpans: [], droppedCount: 0 })
    await fake.waitForMessages(3)
    transport.sendBatch({ spans: [span('after-open')], childSpans: [], droppedCount: 0 })
    await fake.waitForMessages(4)
    expect(fake.received.map((message) => message.type)).toEqual(['handshake', 'span-batch', 'span-batch', 'span-batch'])
    expect(fake.received.slice(1).map(spanIds)).toEqual([['before-start'], ['while-connecting'], ['after-open']])
    expect(fake.received.slice(1).map((message) => message['droppedCount'])).toEqual([0, 0, 0])
    expect(transport.queuedSpanCount).toBe(0)
  })

  it('delivers batches recorded during a collector restart after reconnecting', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, reconnectDelayMs: 500 })
    transport.start()
    await fake.waitForMessages(1)
    for (const client of fake.server.clients) client.terminate()
    await vi.waitFor(() => expect(transport.isConnected).toBe(false))
    transport.sendBatch({ spans: [span('during-restart')], childSpans: [], droppedCount: 0 })
    await fake.waitForMessages(3)
    expect(fake.received.map((message) => message.type)).toEqual(['handshake', 'handshake', 'span-batch'])
    expect(spanIds(fake.received[2])).toEqual(['during-restart'])
  })

  it('drops the oldest queued batches over the bound and counts them into droppedCount', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, reconnectDelayMs: 50, maxQueuedSpans: 3 })
    transport.sendBatch({ spans: [span('oldest-1'), span('oldest-2')], childSpans: [], droppedCount: 1 })
    transport.sendBatch({ spans: [span('middle')], childSpans: [childSpan('middle-child', 'middle')], droppedCount: 0 })
    transport.sendBatch({ spans: [span('newest')], childSpans: [], droppedCount: 0 })
    expect(transport.queuedSpanCount).toBe(3)
    transport.start()
    await fake.waitForMessages(3)
    expect(fake.received.map((message) => message.type)).toEqual(['handshake', 'span-batch', 'span-batch'])
    expect(spanIds(fake.received[1])).toEqual(['middle'])
    expect(fake.received[1]).toMatchObject({ droppedCount: 3, childSpans: [{ id: 'middle-child' }] })
    expect(spanIds(fake.received[2])).toEqual(['newest'])
    expect(fake.received[2]).toMatchObject({ droppedCount: 0 })
  })

  it('keeps memory within the bound when the collector never comes up', async () => {
    fake = await createFakeCollector()
    const unreachablePort = await findUnusedPort()
    transport = new CollectorTransport({ collectorUrl: `ws://127.0.0.1:${unreachablePort}`, app, reconnectDelayMs: 10, maxQueuedSpans: 100 })
    transport.start()
    for (let index = 0; index < 5000; index += 1) {
      expect(() =>
        transport.sendBatch({ spans: [span(`span-${index}`)], childSpans: [childSpan(`child-${index}`, `span-${index}`)], droppedCount: 0 })
      ).not.toThrow()
      expect(transport.queuedSpanCount).toBeLessThanOrEqual(100)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(transport.queuedSpanCount).toBe(100)
  })

  it('sends batches larger than the bound directly while connected', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, maxQueuedSpans: 1 })
    transport.start()
    await fake.waitForMessages(1)
    await vi.waitFor(() => expect(transport.isConnected).toBe(true))
    transport.sendBatch({ spans: [span('first'), span('second')], childSpans: [], droppedCount: 0 })
    await fake.waitForMessages(2)
    expect(spanIds(fake.received[1])).toEqual(['first', 'second'])
    expect(fake.received[1]).toMatchObject({ droppedCount: 0 })
  })

  it('falls back to the default bound for a non-finite maxQueuedSpans', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, maxQueuedSpans: Number.NaN })
    for (let index = 0; index < 1200; index += 1) {
      transport.sendBatch({ spans: [span(`span-${index}`)], childSpans: [], droppedCount: 0 })
    }
    expect(transport.queuedSpanCount).toBe(1000)
  })

  it('bounds the queue at 1000 spans by default', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app })
    for (let index = 0; index < 1500; index += 1) {
      transport.sendBatch({ spans: [span(`span-${index}`)], childSpans: [], droppedCount: 0 })
    }
    expect(transport.queuedSpanCount).toBe(1000)
    transport.start()
    await fake.waitForMessages(1001)
    expect(spanIds(fake.received[1])).toEqual(['span-500'])
    expect(fake.received[1]).toMatchObject({ droppedCount: 500 })
    expect(spanIds(fake.received[1000])).toEqual(['span-1499'])
  })

  it('reconnects and repeats the handshake', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, reconnectDelayMs: 50 })
    transport.start()
    await fake.waitForMessages(1)
    for (const client of fake.server.clients) client.terminate()
    await fake.waitForMessages(2)
    expect(fake.received[1]?.type).toBe('handshake')
  })

  it('sends the ingest token as a bearer authorization header on the upgrade request', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, ingestToken: 'option-token' })
    transport.start()
    await fake.waitForMessages(1)
    expect(fake.upgradeAuthorizations).toEqual(['Bearer option-token'])
  })

  it('falls back to APISCOPE_INGEST_TOKEN and keeps sending it after reconnecting', async () => {
    vi.stubEnv('APISCOPE_INGEST_TOKEN', 'env-token')
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, reconnectDelayMs: 50 })
    transport.start()
    await fake.waitForMessages(1)
    for (const client of fake.server.clients) client.terminate()
    await fake.waitForMessages(2)
    expect(fake.upgradeAuthorizations).toEqual(['Bearer env-token', 'Bearer env-token'])
  })

  it('prefers the explicit option over the environment variable', async () => {
    vi.stubEnv('APISCOPE_INGEST_TOKEN', 'env-token')
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, ingestToken: 'option-token' })
    transport.start()
    await fake.waitForMessages(1)
    expect(fake.upgradeAuthorizations).toEqual(['Bearer option-token'])
  })

  it('sends no authorization header without a token', async () => {
    vi.stubEnv('APISCOPE_INGEST_TOKEN', '')
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app })
    transport.start()
    await fake.waitForMessages(1)
    expect(fake.upgradeAuthorizations).toEqual([undefined])
  })

  it('never throws into the host when the token is not a valid header value', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url(), app, ingestToken: 'bad\ntoken', reconnectDelayMs: 50 })
    expect(() => transport.start()).not.toThrow()
    expect(() => transport.sendBatch({ spans: [span('a')], childSpans: [], droppedCount: 0 })).not.toThrow()
    expect(fake.upgradeAuthorizations).toEqual([])
  })

  it('never throws into the host when the collector url is malformed', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: 'not a url', app, reconnectDelayMs: 50 })
    expect(() => transport.start()).not.toThrow()
  })

  it('accepts an http collector url and connects over websocket', async () => {
    fake = await createFakeCollector()
    transport = new CollectorTransport({ collectorUrl: fake.url().replace('ws://', 'http://'), app })
    transport.start()
    await fake.waitForMessages(1)
    expect(fake.received[0]?.type).toBe('handshake')
  })
})
