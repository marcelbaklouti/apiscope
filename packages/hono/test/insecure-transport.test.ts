import { afterEach, describe, expect, it, vi } from 'vitest'
import { HttpCollectorTransport } from '../src/transport'

const app = { name: 'edge', framework: 'hono', runtime: 'node' as const }

afterEach(() => vi.restoreAllMocks())

describe('insecure transport', () => {
  it('sends nothing over plaintext to a remote collector when a token is set', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 202 }))
    const transport = new HttpCollectorTransport({ collectorUrl: 'http://collector.example', app, ingestToken: 'secret-token' })
    await transport.ensureHandshake([])
    await transport.sendBatch({ spans: [], childSpans: [], droppedCount: 0 })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('sends over https', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 202 }))
    await new HttpCollectorTransport({ collectorUrl: 'https://collector.example', app, ingestToken: 't' }).ensureHandshake([])
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})
