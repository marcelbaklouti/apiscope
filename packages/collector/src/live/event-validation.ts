import {
  BATCH_MAX_CHILD_SPANS,
  boundChildSpan,
  boundRequestSpan,
  boundRouteEntry,
  validateChildSpan,
  validateRequestSpan,
  validateRouteRegistryEntry,
  type AppMetadata,
  type ChildSpan,
  type RequestSpan,
  type RouteRegistryEntry,
  type Runtime
} from '@apiscope/core'
import type { LiveEvent } from '../live-events'

const maximumNameLength = 1024
const runtimes: ReadonlySet<string> = new Set<Runtime>(['node', 'bun', 'deno', 'edge'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maximumNameLength
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function keepValid<Entry>(value: unknown, validate: (entry: unknown) => unknown[], bound: (entry: Entry) => Entry): Entry[] | null {
  if (!Array.isArray(value) || value.length > BATCH_MAX_CHILD_SPANS) return null
  const entries: Entry[] = []
  for (const entry of value) {
    if (validate(entry).length === 0) entries.push(bound(entry as Entry))
  }
  return entries.length === 0 && value.length > 0 ? null : entries
}

function parseApp(value: unknown): AppMetadata | null {
  if (!isRecord(value)) return null
  const { name, framework, runtime, pid } = value
  if (!isName(name) || !isName(framework) || typeof runtime !== 'string' || !runtimes.has(runtime)) return null
  return { name, framework, runtime: runtime as Runtime, ...(typeof pid === 'number' ? { pid } : {}) }
}

export function parseLiveEvent(value: unknown): LiveEvent | null {
  if (!isRecord(value)) return null
  const { type, appName, runId } = value
  switch (type) {
    case 'spans': {
      const spans = keepValid<RequestSpan>(value['spans'], validateRequestSpan, boundRequestSpan)
      const childSpans = keepValid<ChildSpan>(value['childSpans'], validateChildSpan, boundChildSpan)
      return isName(appName) && spans !== null && childSpans !== null ? { type, appName, spans, childSpans } : null
    }
    case 'registry': {
      const routes = keepValid<RouteRegistryEntry>(value['routes'], validateRouteRegistryEntry, boundRouteEntry)
      return isName(appName) && routes !== null ? { type, appName, routes } : null
    }
    case 'app-connected': {
      const app = parseApp(value['app'])
      return app === null ? null : { type, app }
    }
    case 'app-disconnected':
      return isName(appName) ? { type, appName } : null
    case 'dropped': {
      const droppedCount = value['droppedCount']
      return isName(appName) && isCount(droppedCount) ? { type, appName, droppedCount } : null
    }
    case 'load-progress': {
      const { name, snapshot } = value
      if (!isName(runId) || !isName(name) || !isRecord(snapshot)) return null
      const { totalRequests, errorCount, latencyP95 } = snapshot
      if (!isCount(totalRequests) || !isCount(errorCount) || !isCount(latencyP95)) return null
      return { type, runId, name, snapshot: { totalRequests, errorCount, latencyP95 } }
    }
    case 'load-finished': {
      const ok = value['ok']
      return isName(runId) && typeof ok === 'boolean' ? { type, runId, ok } : null
    }
    case 'spans-cleared':
      return { type }
    default:
      return null
  }
}
