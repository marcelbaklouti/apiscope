import type { LiveTransport } from './live/live-transport'

export interface RegisteredApp {
  name: string
  framework: string | null
  runtime: string | null
  connected: boolean
  connectedAt: number
  lastSeenAt: number
  droppedCount: number
}

export interface AppRegistryOptions {
  now?: () => number
  idleAfterMs?: number
  maxApps?: number
}

interface AppState {
  name: string
  framework: string | null
  runtime: string | null
  disconnected: boolean
  connectedAt: number
  lastSeenAt: number
  droppedCount: number
}

export interface AppRegistry {
  list(): RegisteredApp[]
  close(): void
}

export function createAppRegistry(hub: LiveTransport, options: AppRegistryOptions = {}): AppRegistry {
  const now = options.now ?? Date.now
  const idleAfterMs = options.idleAfterMs ?? 5 * 60 * 1000
  const maxApps = options.maxApps ?? 500
  const apps = new Map<string, AppState>()

  function touch(appName: string): AppState {
    const existing = apps.get(appName)
    const timestamp = now()
    if (existing !== undefined) {
      existing.lastSeenAt = timestamp
      existing.disconnected = false
      return existing
    }
    if (apps.size >= maxApps) {
      const oldest = [...apps.values()].reduce((candidate, app) => (app.lastSeenAt < candidate.lastSeenAt ? app : candidate))
      apps.delete(oldest.name)
    }
    const created: AppState = { name: appName, framework: null, runtime: null, disconnected: false, connectedAt: timestamp, lastSeenAt: timestamp, droppedCount: 0 }
    apps.set(appName, created)
    return created
  }

  const unsubscribe = hub.subscribe((event) => {
    if (event.type === 'app-connected') {
      const app = touch(event.app.name)
      app.framework = event.app.framework
      app.runtime = event.app.runtime
    } else if (event.type === 'app-disconnected') {
      const app = apps.get(event.appName)
      if (app !== undefined) app.disconnected = true
    } else if (event.type === 'spans' || event.type === 'registry') {
      touch(event.appName)
    } else if (event.type === 'dropped') {
      touch(event.appName).droppedCount += event.droppedCount
    }
  })

  return {
    list() {
      const timestamp = now()
      return [...apps.values()]
        .map((app) => ({
          name: app.name,
          framework: app.framework,
          runtime: app.runtime,
          connected: !app.disconnected && timestamp - app.lastSeenAt <= idleAfterMs,
          connectedAt: app.connectedAt,
          lastSeenAt: app.lastSeenAt,
          droppedCount: app.droppedCount
        }))
        .sort((first, second) => first.name.localeCompare(second.name))
    },
    close: unsubscribe
  }
}
