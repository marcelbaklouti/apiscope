import { describe, expect, it } from 'vitest'
import { createAppRegistry } from '../src/app-registry'
import { InProcessLiveTransport } from '../src/live-hub'

describe('app registry', () => {
  it('tracks connected apps, activity, disconnects and dropped counts from live events', () => {
    let now = 1000
    const hub = new InProcessLiveTransport()
    const registry = createAppRegistry(hub, { now: () => now, idleAfterMs: 60_000 })
    hub.publish({ type: 'app-connected', app: { name: 'shop', framework: 'express', runtime: 'node' } })
    now = 2000
    hub.publish({ type: 'spans', appName: 'shop', spans: [], childSpans: [] })
    hub.publish({ type: 'dropped', appName: 'shop', droppedCount: 3 })
    hub.publish({ type: 'spans', appName: 'edge', spans: [], childSpans: [] })
    expect(registry.list()).toEqual([
      { name: 'edge', framework: null, runtime: null, connected: true, connectedAt: 2000, lastSeenAt: 2000, droppedCount: 0 },
      { name: 'shop', framework: 'express', runtime: 'node', connected: true, connectedAt: 1000, lastSeenAt: 2000, droppedCount: 3 }
    ])
    hub.publish({ type: 'app-disconnected', appName: 'shop' })
    now = 70_000
    expect(registry.list().map((app) => [app.name, app.connected])).toEqual([
      ['edge', false],
      ['shop', false]
    ])
    registry.close()
  })
})
