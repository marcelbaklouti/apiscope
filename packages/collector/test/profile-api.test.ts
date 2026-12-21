import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { encodeWireMessage, PROTOCOL_VERSION } from '@apiscope/core'
import { createCollector, type Collector } from '../src/index'

let collector: Collector | undefined
let app: WebSocket | undefined

afterEach(async () => {
  app?.terminate()
  await collector?.close()
})

describe('profile api', () => {
  it('answers 409 while a capture of the same app is running', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/ingest`)
    app = socket
    const requestIds: string[] = []
    socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type?: string; requestId?: string }
      if (message.type === 'profile-request' && message.requestId !== undefined) requestIds.push(message.requestId)
    })
    await new Promise((resolve) => socket.once('open', resolve))
    socket.send(
      encodeWireMessage({ type: 'handshake', protocolVersion: PROTOCOL_VERSION, app: { name: 'orders', framework: 'express', runtime: 'node' }, routes: [] })
    )
    await vi.waitFor(() => expect(collector?.connectedApp('orders')).toBe('orders'))
    const requestProfile = () =>
      fetch(`http://127.0.0.1:${port}/api/profiles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appName: 'orders', durationMs: 60_000 })
      })
    const first = requestProfile()
    await vi.waitFor(() => expect(requestIds).toHaveLength(1))
    const second = await requestProfile()
    expect(second.status).toBe(409)
    expect(requestIds).toHaveLength(1)
    socket.send(
      encodeWireMessage({
        type: 'profile-result',
        protocolVersion: PROTOCOL_VERSION,
        requestId: requestIds[0]!,
        ok: true,
        flamegraph: { name: '(program)', file: '', line: 0, value: 1, children: [] },
        pprofBase64: 'AAA='
      })
    )
    expect((await first).status).toBe(202)
  })
})
