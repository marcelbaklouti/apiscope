import { create } from 'zustand'
import type { AppMetadata } from '@apiscope/core'
import type { Child, DashboardApp, InsightsResponse, LoadProgress, RouteEntry, Span, SpanQuery } from './types'

export interface LoadPrefill {
  method: string
  path: string
  p95MaxMs: number | null
}


const spanLimit = 2000

interface SpanBatch {
  spans: Span[]
  childSpans: Child[]
}

function mergeSpanBatch(
  currentSpans: Span[],
  currentChildren: Record<string, Child[]>,
  batch: SpanBatch
): { spans: Span[]; childSpansByParent: Record<string, Child[]> } {
  const combinedSpans = batch.spans.length === 0 ? currentSpans : [...batch.spans, ...currentSpans]
  const nextSpans = combinedSpans.length > spanLimit ? combinedSpans.slice(0, spanLimit) : combinedSpans
  const keptSpanIds = new Set(nextSpans.map((span) => span.id))
  const childSpansByParent: Record<string, Child[]> = {}
  if (combinedSpans.length > spanLimit) {
    for (const [parentSpanId, children] of Object.entries(currentChildren)) {
      if (keptSpanIds.has(parentSpanId)) childSpansByParent[parentSpanId] = children
    }
  } else {
    Object.assign(childSpansByParent, currentChildren)
  }
  for (const child of batch.childSpans) {
    if (!keptSpanIds.has(child.parentSpanId)) continue
    const siblings = childSpansByParent[child.parentSpanId] ?? []
    if (siblings.some((sibling) => sibling.id === child.id)) continue
    childSpansByParent[child.parentSpanId] = [...siblings, child]
  }
  return { spans: nextSpans, childSpansByParent }
}

interface DashboardState {
  spans: Span[]
  childSpansByParent: Record<string, Child[]>
  routes: RouteEntry[]
  apps: DashboardApp[]
  droppedTotal: number
  paused: boolean
  pausedBacklog: SpanBatch
  loadPrefill: LoadPrefill | null
  requestFilterPrefill: SpanQuery | null
  setLoadPrefill(prefill: LoadPrefill | null): void
  setRequestFilterPrefill(prefill: SpanQuery | null): void
  setPaused(paused: boolean): void
  clearSpans(): void
  hydrateApps(apps: DashboardApp[]): void
  progressByRun: Record<string, { name: string; snapshot: LoadProgress; finished: boolean; ok: boolean | null }>
  insights: InsightsResponse | null
  insightsLoading: boolean
  insightsError: string | null
  insightsDismissed: string[]
  setInsights(response: InsightsResponse): void
  setInsightsLoading(loading: boolean): void
  setInsightsError(error: string | null): void
  dismissFinding(ruleId: string, routePattern: string | undefined): void
  restoreDismissed(): void
  addSpans(spans: Span[], childSpans: Child[]): void
  setRoutes(appName: string, routes: RouteEntry[]): void
  refreshRoutes(routes: RouteEntry[]): void
  appConnected(app: AppMetadata): void
  appDisconnected(appName: string): void
  addDropped(appName: string, count: number): void
  loadProgress(runId: string, name: string, snapshot: LoadProgress): void
  loadFinished(runId: string, ok: boolean): void
  hydrate(spans: Span[], routes: RouteEntry[]): void
}

export const useDashboardStore = create<DashboardState>((set) => ({
  spans: [],
  childSpansByParent: {},
  routes: [],
  apps: [],
  droppedTotal: 0,
  paused: false,
  pausedBacklog: { spans: [], childSpans: [] },
  loadPrefill: null,
  requestFilterPrefill: null,
  setLoadPrefill: (prefill) => set({ loadPrefill: prefill }),
  setRequestFilterPrefill: (prefill) => set({ requestFilterPrefill: prefill }),
  setPaused: (paused) =>
    set((state) => {
      if (paused) return { paused: true }
      return {
        paused: false,
        pausedBacklog: { spans: [], childSpans: [] },
        ...mergeSpanBatch(state.spans, state.childSpansByParent, state.pausedBacklog)
      }
    }),
  clearSpans: () => set({ spans: [], childSpansByParent: {}, pausedBacklog: { spans: [], childSpans: [] } }),
  hydrateApps: (apps) => set({ apps }),
  progressByRun: {},
  insights: null,
  insightsLoading: false,
  insightsError: null,
  insightsDismissed: [],
  setInsights: (response) => set({ insights: response, insightsError: null, insightsLoading: false }),
  setInsightsLoading: (loading) => set({ insightsLoading: loading }),
  setInsightsError: (error) => set({ insightsError: error, insightsLoading: false }),
  dismissFinding: (ruleId, routePattern) =>
    set((state) => {
      const key = `${ruleId}::${routePattern ?? ''}`
      return state.insightsDismissed.includes(key)
        ? state
        : { insightsDismissed: [...state.insightsDismissed, key] }
    }),
  restoreDismissed: () => set({ insightsDismissed: [] }),
  addSpans: (spans, childSpans) =>
    set((state) => {
      if (state.paused) {
        return {
          pausedBacklog: {
            spans: [...spans, ...state.pausedBacklog.spans].slice(0, spanLimit),
            childSpans: [...state.pausedBacklog.childSpans, ...childSpans].slice(-spanLimit * 4)
          }
        }
      }
      return mergeSpanBatch(state.spans, state.childSpansByParent, { spans, childSpans })
    }),
  setRoutes: (appName, routes) =>
    set((state) => {
      const previousByKey = new Map(
        state.routes
          .filter((route) => route.appName === appName)
          .map((route) => [`${route.method} ${route.pattern}`, route.nPlusOneRequests])
      )
      const merged = routes.map((route) => ({
        ...route,
        nPlusOneRequests: previousByKey.get(`${route.method} ${route.pattern}`) ?? route.nPlusOneRequests
      }))
      return { routes: [...state.routes.filter((route) => route.appName !== appName), ...merged] }
    }),
  refreshRoutes: (routes) => set({ routes }),
  appConnected: (app) =>
    set((state) => {
      const existing = state.apps.find((entry) => entry.name === app.name)
      const connectedApp: DashboardApp = {
        name: app.name,
        framework: app.framework,
        runtime: app.runtime,
        connected: true,
        droppedCount: existing?.droppedCount ?? 0
      }
      return {
        apps: [...state.apps.filter((entry) => entry.name !== app.name), connectedApp].sort((first, second) =>
          first.name.localeCompare(second.name)
        )
      }
    }),
  appDisconnected: (appName) =>
    set((state) => ({ apps: state.apps.map((entry) => (entry.name === appName ? { ...entry, connected: false } : entry)) })),
  addDropped: (appName, count) =>
    set((state) => ({
      droppedTotal: state.droppedTotal + count,
      apps: state.apps.map((entry) => (entry.name === appName ? { ...entry, droppedCount: entry.droppedCount + count } : entry))
    })),
  loadProgress: (runId, name, snapshot) =>
    set((state) => ({
      progressByRun: { ...state.progressByRun, [runId]: { name, snapshot, finished: false, ok: null } }
    })),
  loadFinished: (runId, ok) =>
    set((state) => {
      const existing = state.progressByRun[runId]
      if (existing === undefined) return state
      return { progressByRun: { ...state.progressByRun, [runId]: { ...existing, finished: true, ok } } }
    }),
  hydrate: (spans, routes) => set({ spans: spans.slice(0, spanLimit), childSpansByParent: {}, routes })
}))
