import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION, encodeWireMessage, type ProfileRequestMessage } from '@apiscope/core'
import { ProfileBusyError, ProfileChannelRegistry } from '../src/profiles/registry'
import { ProfileResultStore } from '../src/profiles/store'

interface FakeSocket {
  sent: string[]
  send(data: string): void
}

function fakeSocket(): FakeSocket {
  const sent: string[] = []
  return {
    sent,
    send(data: string) {
      sent.push(data)
    }
  }
}

function sentRequest(socket: FakeSocket, index = 0): ProfileRequestMessage {
  const raw = socket.sent[index]
  if (raw === undefined) throw new Error('no request sent')
  return JSON.parse(raw) as ProfileRequestMessage
}

function resultFor(requestId: string): string {
  return encodeWireMessage({
    type: 'profile-result',
    protocolVersion: PROTOCOL_VERSION,
    requestId,
    ok: true,
    flamegraph: { name: '(program)', file: '', line: 0, value: 1, children: [] },
    pprofBase64: 'AAA='
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ProfileChannelRegistry', () => {
  it('uses unpredictable 128-bit request ids', () => {
    const registry = new ProfileChannelRegistry()
    const socket = fakeSocket()
    registry.registerApp('app', socket)
    registry.registerApp('other-app', socket)
    void registry.requestProfile('app', 100).catch(() => {})
    void registry.requestProfile('other-app', 100).catch(() => {})
    const firstId = sentRequest(socket, 0).requestId
    const secondId = sentRequest(socket, 1).requestId
    expect(firstId).toMatch(/^[0-9a-f]{32}$/)
    expect(secondId).toMatch(/^[0-9a-f]{32}$/)
    expect(firstId).not.toBe(secondId)
  })

  it('resolves a request with the result received on the socket it was sent to', async () => {
    const registry = new ProfileChannelRegistry()
    const socket = fakeSocket()
    registry.registerApp('app', socket)
    const pending = registry.requestProfile('app', 100)
    const { requestId } = sentRequest(socket)
    expect(registry.handleInboundMessage(resultFor(requestId), socket)).toBe(true)
    await expect(pending).resolves.toEqual({
      ok: true,
      flamegraph: { name: '(program)', file: '', line: 0, value: 1, children: [] },
      pprofBase64: 'AAA='
    })
  })

  it('ignores a spoofed result for the request id arriving from another socket', async () => {
    const registry = new ProfileChannelRegistry()
    const targetSocket = fakeSocket()
    const spoofingSocket = fakeSocket()
    registry.registerApp('app', targetSocket)
    registry.registerApp('attacker', spoofingSocket)
    const pending = registry.requestProfile('app', 100)
    const { requestId } = sentRequest(targetSocket)
    const spoofed = encodeWireMessage({ type: 'profile-result', protocolVersion: PROTOCOL_VERSION, requestId, ok: false, error: 'spoofed' })
    expect(registry.handleInboundMessage(spoofed, spoofingSocket)).toBe(true)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(settled).toBe(false)
    registry.handleInboundMessage(resultFor(requestId), targetSocket)
    await expect(pending).resolves.toMatchObject({ ok: true })
  })

  it('does not consume messages that are not profile results', () => {
    const registry = new ProfileChannelRegistry()
    const socket = fakeSocket()
    const handshake = encodeWireMessage({
      type: 'handshake',
      protocolVersion: PROTOCOL_VERSION,
      app: { name: 'app', framework: 'express', runtime: 'node' },
      routes: []
    })
    expect(registry.handleInboundMessage(handshake, socket)).toBe(false)
    expect(registry.handleInboundMessage('{not json', socket)).toBe(false)
  })

  it('rejects pending requests when their app unregisters', async () => {
    const registry = new ProfileChannelRegistry()
    const socket = fakeSocket()
    registry.registerApp('app', socket)
    const pending = registry.requestProfile('app', 60000)
    registry.unregisterApp('app')
    await expect(pending).rejects.toThrow(/disconnected/)
  })

  it('keeps a newer registration when an older socket for the same app unregisters', () => {
    const registry = new ProfileChannelRegistry()
    const olderSocket = fakeSocket()
    const newerSocket = fakeSocket()
    registry.registerApp('app', olderSocket)
    registry.registerApp('app', newerSocket)
    registry.unregisterApp('app', olderSocket)
    expect(registry.isConnected('app')).toBe(true)
    registry.unregisterApp('app', newerSocket)
    expect(registry.isConnected('app')).toBe(false)
  })

  it('rejects a request that receives no result before the timeout', async () => {
    vi.useFakeTimers()
    const registry = new ProfileChannelRegistry()
    registry.registerApp('app', fakeSocket())
    const pending = registry.requestProfile('app', 100)
    const assertion = expect(pending).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(10000)
    await assertion
  })

  it('rejects instead of throwing when sending the request fails', async () => {
    const registry = new ProfileChannelRegistry()
    registry.registerApp('app', {
      send() {
        throw new Error('socket closed')
      }
    })
    await expect(registry.requestProfile('app', 100)).rejects.toThrow(/socket closed/)
  })

  it('allows one capture per app at a time and frees the slot when it ends', async () => {
    const registry = new ProfileChannelRegistry()
    const socket = fakeSocket()
    const otherSocket = fakeSocket()
    registry.registerApp('app', socket)
    registry.registerApp('other-app', otherSocket)
    const first = registry.requestProfile('app', 100)
    await expect(registry.requestProfile('app', 100)).rejects.toBeInstanceOf(ProfileBusyError)
    expect(socket.sent).toHaveLength(1)
    void registry.requestProfile('other-app', 100).catch(() => {})
    expect(otherSocket.sent).toHaveLength(1)
    registry.handleInboundMessage(resultFor(sentRequest(socket).requestId), socket)
    await first
    void registry.requestProfile('app', 100).catch(() => {})
    expect(socket.sent).toHaveLength(2)
  })

  it('frees the slot after a timeout, a disconnect and a failed send', async () => {
    vi.useFakeTimers()
    const registry = new ProfileChannelRegistry()
    registry.registerApp('app', fakeSocket())
    const timedOut = expect(registry.requestProfile('app', 100)).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(10_000)
    await timedOut
    const disconnected = expect(registry.requestProfile('app', 100)).rejects.toThrow(/disconnected/)
    registry.unregisterApp('app')
    await disconnected
    registry.registerApp('app', {
      send() {
        throw new Error('socket closed')
      }
    })
    await expect(registry.requestProfile('app', 100)).rejects.toThrow(/socket closed/)
    await expect(registry.requestProfile('app', 100)).rejects.toThrow(/socket closed/)
  })

  it('never asks an app for more than 60 seconds', async () => {
    const registry = new ProfileChannelRegistry()
    const socket = fakeSocket()
    registry.registerApp('app', socket)
    void registry.requestProfile('app', 10_000_000).catch(() => {})
    expect(sentRequest(socket).durationMs).toBe(60_000)
    await expect(registry.requestProfile('app', Number.NaN)).rejects.toThrow(/positive number/)
  })

  it('reports a result that is not base64 as a failed capture', async () => {
    const registry = new ProfileChannelRegistry()
    const socket = fakeSocket()
    registry.registerApp('app', socket)
    const pending = registry.requestProfile('app', 100)
    const message = JSON.parse(resultFor(sentRequest(socket).requestId)) as Record<string, unknown>
    registry.handleInboundMessage(JSON.stringify({ ...message, pprofBase64: '<html>' }), socket)
    await expect(pending).resolves.toMatchObject({ ok: false, error: expect.stringContaining('base64') as string })
  })
})

describe('ProfileResultStore', () => {
  const profile = {
    appName: 'app',
    capturedAt: 1,
    flamegraph: { name: '(program)', file: '', line: 0, value: 1, children: [] },
    pprofBase64: 'AAA='
  }

  it('assigns unpredictable 128-bit ids to added profiles', () => {
    const store = new ProfileResultStore()
    const first = store.add(profile)
    const second = store.add(profile)
    expect(first.id).toMatch(/^[0-9a-f]{32}$/)
    expect(second.id).not.toBe(first.id)
    expect(store.get(first.id)).toEqual({ ...profile, id: first.id })
  })

  it('evicts the oldest profiles beyond capacity', () => {
    const store = new ProfileResultStore()
    const added = Array.from({ length: 51 }, () => store.add(profile))
    expect(store.get(added[0]!.id)).toBeNull()
    expect(store.get(added[50]!.id)).not.toBeNull()
  })

  it('stores only the known fields of a flamegraph', () => {
    const store = new ProfileResultStore()
    const child = { name: 'work', file: 'app.ts', line: 3, value: 2, children: [], pad: [{}, {}] }
    const padded = { ...profile.flamegraph, children: [child], pad: Array.from({ length: 1000 }, () => ({})) }
    const stored = store.add({ ...profile, flamegraph: padded })
    expect(store.get(stored.id)?.flamegraph).toEqual({
      ...profile.flamegraph,
      children: [{ name: 'work', file: 'app.ts', line: 3, value: 2, children: [] }]
    })
  })

  it('evicts the oldest profiles beyond the byte budget but keeps the newest', () => {
    const store = new ProfileResultStore({ maxStoredBytes: 10_000 })
    const added = Array.from({ length: 5 }, () => store.add({ ...profile, pprofBase64: 'A'.repeat(4000) }))
    expect(added.map((entry) => store.get(entry.id) !== null)).toEqual([false, false, false, true, true])
    const oversized = store.add({ ...profile, pprofBase64: 'A'.repeat(20_000) })
    expect(added.every((entry) => store.get(entry.id) === null)).toBe(true)
    expect(store.get(oversized.id)).not.toBeNull()
  })
})
