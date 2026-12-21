export interface RouteWindow {
  durations: number[]
  cursor: number
}

export interface RouteWindowsOptions {
  windowSize: number
  maxWindowsPerApp?: number
  maxWindows?: number
}

export class RouteWindows {
  private readonly windowsByApp = new Map<string, Map<string, RouteWindow>>()
  private readonly windowSize: number
  private readonly maxWindowsPerApp: number
  private readonly maxWindows: number
  private windowCount = 0

  constructor(options: RouteWindowsOptions) {
    this.windowSize = options.windowSize
    this.maxWindowsPerApp = options.maxWindowsPerApp ?? 1000
    this.maxWindows = options.maxWindows ?? 10_000
  }

  get size(): number {
    return this.windowCount
  }

  windowFor(appName: string, routeKey: string): RouteWindow {
    const appWindows = this.windowsByApp.get(appName) ?? new Map<string, RouteWindow>()
    this.windowsByApp.delete(appName)
    this.windowsByApp.set(appName, appWindows)
    const existing = appWindows.get(routeKey)
    if (existing !== undefined) {
      appWindows.delete(routeKey)
      appWindows.set(routeKey, existing)
      return existing
    }
    const created: RouteWindow = { durations: [], cursor: 0 }
    appWindows.set(routeKey, created)
    this.windowCount += 1
    if (appWindows.size > this.maxWindowsPerApp) this.evictOldestWindow(appWindows)
    while (this.windowCount > this.maxWindows) this.evictFromLeastRecentApp()
    return created
  }

  observe(window: RouteWindow, duration: number): void {
    window.durations[window.cursor] = duration
    window.cursor = (window.cursor + 1) % this.windowSize
  }

  private evictOldestWindow(appWindows: Map<string, RouteWindow>): void {
    const oldestKey = appWindows.keys().next().value
    if (oldestKey === undefined) return
    appWindows.delete(oldestKey)
    this.windowCount -= 1
  }

  private evictFromLeastRecentApp(): void {
    const [appName, appWindows] = this.windowsByApp.entries().next().value ?? []
    if (appName === undefined || appWindows === undefined) return
    this.evictOldestWindow(appWindows)
    if (appWindows.size === 0) this.windowsByApp.delete(appName)
  }
}
