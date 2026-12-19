import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION, encodeWireMessage, type ProfileRequestMessage } from '@apiscope/core'
import { ProfileChannelRegistry } from '../src/profiles/registry'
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
    void registry.requestProfile('app', 100).catch(() => {})
    void registry.requestProfile('app', 100).catch(() => {})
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
})
