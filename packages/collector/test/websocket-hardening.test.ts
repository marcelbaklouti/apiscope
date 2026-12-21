import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { connect as connectSocket, type AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { hash as hashPassword } from 'argon2'
import * as core from '@apiscope/core'
import { createDashboardAuthenticator, type DashboardAuthenticator, type DashboardSession } from '../src/auth/dashboard-auth'
import { createCollector, InProcessLiveTransport, type Collector, type IngestProcessor } from '../src/index'
import { ProfileChannelRegistry } from '../src/profiles/registry'
import { attachWebSockets, type WebSocketOptions } from '../src/websocket'

vi.mock('@apiscope/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@apiscope/core')>()
  return { ...actual, decodeWireValue: vi.fn(actual.decodeWireValue), decodeWireMessage: vi.fn(actual.decodeWireMessage) }
})

const cleanups: Array<() => unknown> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.mocked(core.decodeWireValue).mockClear()
  vi.mocked(core.decodeWireMessage).mockClear()
})

function connect(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers })
    socket.once('open', () => {
      socket.on('error', () => {})
      resolve(socket)
    })
    socket.once('error', reject)
  })
}

function closeCodeOf(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => socket.once('close', (code) => resolve(code)))
}

async function startCollector(options: Partial<Parameters<typeof createCollector>[0]> = {}): Promise<{ collector: Collector; port: number }> {
  const collector = createCollector({ dbPath: ':memory:', port: 0, ...options })
  const { port } = await collector.listen()
  cleanups.push(() => collector.close())
  return { collector, port }
}

async function expectStillServing(port: number): Promise<void> {
  expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
}

async function serveSockets(input: {
  dashboardAuth?: DashboardAuthenticator
  processDecoded?: (...input: unknown[]) => Promise<unknown>
  profileChannel?: ProfileChannelRegistry
  options?: WebSocketOptions
}): Promise<{ server: Server; port: number; hub: InProcessLiveTransport }> {
  const server = createServer()
  const hub = new InProcessLiveTransport()
  const processor = { processDecoded: input.processDecoded ?? (async () => ({ ok: true, appName: 'app' })) } as unknown as IngestProcessor
  const sockets = attachWebSockets(server, processor, hub, undefined, undefined, input.profileChannel, input.dashboardAuth, input.options)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => {
    sockets.closeAllSockets()
    return new Promise((resolve) => server.close(resolve))
  })
  return { server, port: (server.address() as AddressInfo).port, hub }
}

function sessionAuthenticator(resolveSession: () => Promise<DashboardSession | null>, revocations = new EventEmitter()): DashboardAuthenticator {
  return {
    mode: 'password',
    routes: new Map(),
    requiresLoginRedirect: true,
    authenticate: async () => (await resolveSession())?.identity ?? null,
    resolveSession,
    onSessionRevoked(listener) {
      revocations.on('revoked', listener)
      return () => revocations.off('revoked', listener)
    }
  }
}

function sessionLasting(milliseconds: number, sessionId = 'session-1'): DashboardSession {
  return { identity: { subject: 'bob', displayName: 'Bob' }, sessionId, expiresAt: Date.now() + milliseconds }
}

function unmaskedTextFrame(): Buffer {
  return Buffer.from([0x81, 0x02, 0x68, 0x69])
}

function rawSocketOf(socket: WebSocket): NodeJS.WritableStream {
  return (socket as unknown as { _socket: NodeJS.WritableStream })._socket
}

describe('malformed websocket frames', () => {
  const uncaughtException = vi.fn()

  beforeEach(() => {
    uncaughtException.mockClear()
    process.on('uncaughtException', uncaughtException)
  })

  afterEach(() => {
    process.off('uncaughtException', uncaughtException)
    expect(uncaughtException).not.toHaveBeenCalled()
  })

  it('closes only the ingest socket that sends an oversized frame', async () => {
    const { port } = await startCollector({ maxBodyBytes: 1024 })
    const bystander = await connect(`ws://127.0.0.1:${port}/ws/ingest`)
    const offender = await connect(`ws://127.0.0.1:${port}/ws/ingest`)
    const offenderClosed = closeCodeOf(offender)
    offender.send('x'.repeat(4096))
    expect(await offenderClosed).toBe(1009)
    expect(bystander.readyState).toBe(WebSocket.OPEN)
    await expectStillServing(port)
  })

  it('closes only the live socket that sends more than 64 KiB', async () => {
    const { port } = await startCollector()
    const offender = await connect(`ws://127.0.0.1:${port}/ws/live`)
    const offenderClosed = closeCodeOf(offender)
    offender.send('x'.repeat(70 * 1024))
    expect(await offenderClosed).toBe(1009)
    await expectStillServing(port)
  })

  it.each(['/ws/ingest', '/ws/live'])('survives an unmasked frame on %s', async (path) => {
    const { port } = await startCollector()
    const offender = await connect(`ws://127.0.0.1:${port}${path}`)
    const offenderClosed = closeCodeOf(offender)
    rawSocketOf(offender).write(unmaskedTextFrame())
    expect(await offenderClosed).toBe(1002)
    await expectStillServing(port)
  })
})

describe('ingest frame handling', () => {
  it('answers an error and keeps the socket when handling a frame throws', async () => {
    const { port } = await serveSockets({})
    const socket = await connect(`ws://127.0.0.1:${port}/ws/ingest`)
    vi.mocked(core.decodeWireValue).mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded')
    })
    const reply = new Promise((resolve) => socket.once('message', (data) => resolve(JSON.parse(String(data)))))
    socket.send('{}')
    expect(await reply).toEqual({ error: 'ingest failed' })
    expect(socket.readyState).toBe(WebSocket.OPEN)
  })

  it('decodes each frame once', async () => {
    const { port } = await startCollector()
    const socket = await connect(`ws://127.0.0.1:${port}/ws/ingest`)
    const reply = new Promise((resolve) => socket.once('message', (data) => resolve(JSON.parse(String(data)))))
    socket.send(core.encodeWireMessage({ type: 'handshake', protocolVersion: core.PROTOCOL_VERSION, app: { name: 'a', framework: 'express', runtime: 'node' }, routes: [] }))
    expect(await reply).toEqual({ accepted: true })
    expect(vi.mocked(core.decodeWireValue)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(core.decodeWireMessage)).not.toHaveBeenCalled()
  })

  it('drops profile results nobody asked for before validating them', async () => {
    const processDecoded = vi.fn(async () => ({ ok: true, appName: 'app' }))
    const { port } = await serveSockets({ profileChannel: new ProfileChannelRegistry(), processDecoded })
    const socket = await connect(`ws://127.0.0.1:${port}/ws/ingest`)
    const reply = new Promise((resolve) => socket.once('message', resolve))
    socket.send(JSON.stringify({ type: 'profile-result', protocolVersion: 1, requestId: 'unsolicited', ok: false, flamegraph: { children: [{}, {}] } }))
    socket.send('{}')
    await reply
    expect(vi.mocked(core.decodeWireValue)).toHaveBeenCalledTimes(1)
    expect(processDecoded).toHaveBeenCalledTimes(1)
  })

  it('still delivers a requested profile result', async () => {
    const { collector, port } = await startCollector()
    const socket = await connect(`ws://127.0.0.1:${port}/ws/ingest`)
    socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type?: string; requestId?: string }
      if (message.type !== 'profile-request' || message.requestId === undefined) return
      socket.send(core.encodeWireMessage({ type: 'profile-result', protocolVersion: core.PROTOCOL_VERSION, requestId: message.requestId, ok: false, error: 'no profiler' }))
    })
    socket.send(core.encodeWireMessage({ type: 'handshake', protocolVersion: core.PROTOCOL_VERSION, app: { name: 'profiled', framework: 'express', runtime: 'node' }, routes: [] }))
    await vi.waitFor(() => expect(collector.connectedApp('profiled')).toBe('profiled'))
    expect(await collector.requestProfile('profiled', 1000)).toEqual({ ok: false, error: 'no profiler' })
  })
})

describe('/ws/live upgrade', () => {
  it('survives a connection reset while the session is being checked', async () => {
    let finishAuthentication: (session: DashboardSession | null) => void = () => {}
    const authentication = new Promise<DashboardSession | null>((resolve) => {
      finishAuthentication = resolve
    })
    const started = vi.fn()
    const { server, port } = await serveSockets({
      dashboardAuth: sessionAuthenticator(() => {
        started()
        return authentication
      })
    })
    let upgradeSocket: import('node:stream').Duplex | undefined
    server.prependListener('upgrade', (_request, socket) => {
      upgradeSocket = socket
    })
    const client = connectSocket(port, '127.0.0.1')
    client.on('error', () => {})
    client.write(
      `GET /ws/live HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`
    )
    await vi.waitFor(() => expect(started).toHaveBeenCalled())
    expect(upgradeSocket?.listenerCount('error')).toBeGreaterThan(0)
    const closed = new Promise((resolve) => upgradeSocket?.once('close', resolve))
    client.resetAndDestroy()
    await closed
    finishAuthentication(sessionLasting(60_000))
    const healthy = await connect(`ws://127.0.0.1:${port}/ws/live`)
    expect(healthy.readyState).toBe(WebSocket.OPEN)
  })

  it('gives up on an authentication that never finishes', async () => {
    const { port } = await serveSockets({
      dashboardAuth: sessionAuthenticator(() => new Promise(() => {})),
      options: { upgradeAuthenticationTimeoutMs: 50 }
    })
    await expect(connect(`ws://127.0.0.1:${port}/ws/live`)).rejects.toThrow(/503/)
  })
})

describe('/ws/live session lifetime', () => {
  it('closes at logout with the real password authenticator', async () => {
    const passwordHash = await hashPassword('correct horse', { memoryCost: 1024, timeCost: 2, parallelism: 1 })
    const dashboardAuth = await createDashboardAuthenticator({
      mode: 'password',
      sessionSecret: 'c0ffee5ca1ab1e0ddba11deadbeef0123456789abcdef',
      users: [{ username: 'bob', passwordHash }]
    })
    const { port } = await startCollector({ dashboardAuth })
    const loginResponse = await fetch(`http://127.0.0.1:${port}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'correct horse' })
    })
    const cookie = loginResponse.headers.getSetCookie()[0]?.split(';')[0] ?? ''
    const live = await connect(`ws://127.0.0.1:${port}/ws/live`, { cookie })
    const liveClosed = closeCodeOf(live)
    expect((await fetch(`http://127.0.0.1:${port}/auth/logout`, { method: 'POST', headers: { cookie } })).status).toBe(200)
    expect(await liveClosed).toBe(1008)
    await expect(connect(`ws://127.0.0.1:${port}/ws/live`, { cookie })).rejects.toThrow(/401/)
  })

  it('closes the socket when the session expires', async () => {
    const { port } = await serveSockets({ dashboardAuth: sessionAuthenticator(async () => sessionLasting(200)) })
    const live = await connect(`ws://127.0.0.1:${port}/ws/live`)
    expect(await closeCodeOf(live)).toBe(1008)
  })

  it('closes the socket when a later check no longer accepts the session', async () => {
    let session: DashboardSession | null = sessionLasting(60_000)
    const { port, hub } = await serveSockets({
      dashboardAuth: sessionAuthenticator(async () => session),
      options: { liveReauthenticationIntervalMs: 40 }
    })
    const live = await connect(`ws://127.0.0.1:${port}/ws/live`)
    const received = vi.fn()
    live.on('message', received)
    await new Promise((resolve) => setTimeout(resolve, 150))
    hub.publish({ type: 'spans-cleared' })
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1))
    session = null
    expect(await closeCodeOf(live)).toBe(1008)
  })

  it('closes the sockets of a session at logout and leaves others open', async () => {
    const revocations = new EventEmitter()
    const sessions = [sessionLasting(60_000, 'leaving'), sessionLasting(60_000, 'staying')]
    const { port } = await serveSockets({ dashboardAuth: sessionAuthenticator(async () => sessions.shift() ?? null, revocations) })
    const leaving = await connect(`ws://127.0.0.1:${port}/ws/live`)
    const staying = await connect(`ws://127.0.0.1:${port}/ws/live`)
    const leavingClosed = closeCodeOf(leaving)
    revocations.emit('revoked', 'leaving')
    expect(await leavingClosed).toBe(1008)
    expect(staying.readyState).toBe(WebSocket.OPEN)
  })
})
