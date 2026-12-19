import { describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { createCollector } from '../src/index'

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

function closeCodeOf(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => socket.once('close', (code) => resolve(code)))
}

function withinMilliseconds<T>(promise: Promise<T>, limitMs: number): Promise<T | 'timed out'> {
  return Promise.race([promise, new Promise<'timed out'>((resolve) => setTimeout(() => resolve('timed out'), limitMs))])
}

describe('collector shutdown', () => {
  it('closes open adapter and dashboard sockets so close() finishes and adapters reconnect elsewhere', async () => {
    const collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    const adapterSocket = await connect(`ws://127.0.0.1:${port}/ws/ingest`)
    const dashboardSocket = await connect(`ws://127.0.0.1:${port}/ws/live`)
    const adapterClosed = closeCodeOf(adapterSocket)
    const dashboardClosed = closeCodeOf(dashboardSocket)

    const outcome = await withinMilliseconds(collector.close(), 2000)

    expect(outcome).not.toBe('timed out')
    expect(await adapterClosed).toBe(1001)
    expect(await dashboardClosed).toBe(1001)
  })
})
