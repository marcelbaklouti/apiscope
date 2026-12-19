import { createServer } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCollector, type Collector } from '@apiscope/collector'
import { BATCH_FLUSH_THRESHOLD, type RequestSpan } from '@apiscope/core'
import { AdapterRuntime, CollectorTransport } from '../src/index'

let collector: Collector | undefined
let runtime: AdapterRuntime | undefined

afterEach(async () => {
  await runtime?.shutdown()
  await collector?.close()
  runtime = undefined
  collector = undefined
})

function span(id: string): RequestSpan {
  return {
    id,
    traceId: 't',
    method: 'GET',
    routePattern: '/early',
    actualPath: '/early',
    statusCode: 200,
    timing: { start: Date.now(), ttfb: null, duration: 1 },
    framework: 'express',
    runtime: 'node'
  }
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

function startRuntime(port: number, appName: string): AdapterRuntime {
  const transport = new CollectorTransport({
    collectorUrl: `ws://127.0.0.1:${port}`,
    app: { name: appName, framework: 'express', runtime: 'node' },
    reconnectDelayMs: 50
  })
  const started = new AdapterRuntime({ appName, framework: 'express', transport })
  started.start()
  return started
}

async function expectStoredSpanIds(activeCollector: Collector, expectedIds: string[]): Promise<void> {
  await vi.waitFor(
    async () => {
      const stored = await activeCollector.store.recentSpans(1000)
      expect(stored.map((entry) => entry.id).sort()).toEqual([...expectedIds].sort())
    },
    { timeout: 5000 }
  )
}

describe('spans recorded before the collector connection opens', () => {
  it('reach the collector when a full batch is flushed right after the runtime starts', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    runtime = startRuntime(port, 'early-app')
    const earlyIds = Array.from({ length: BATCH_FLUSH_THRESHOLD }, (unused, index) => `early-${index}`)
    for (const id of earlyIds) runtime.recordSpan(span(id))
    await expectStoredSpanIds(collector, earlyIds)
  })

  it('reach the collector when it starts after the app', async () => {
    const port = await findUnusedPort()
    runtime = startRuntime(port, 'late-collector-app')
    runtime.recordSpan(span('before-collector'))
    await new Promise((resolve) => setTimeout(resolve, 400))
    collector = createCollector({ dbPath: ':memory:', port })
    await collector.listen()
    await expectStoredSpanIds(collector, ['before-collector'])
  })
})
