import { toSpanError, type SpanError } from '@apiscope/core'

export type SpanEmitter = (error: SpanError | undefined) => void

export interface RequestErrorCorrelatorOptions {
  lateErrorWindowMs?: number
  maxTrackedRequests?: number
}

export interface ReportedRequest {
  method: string
  path: string
}

interface TrackedRequest {
  method: string
  rawUrl: string
  pathname: string
  error?: SpanError
}

interface HeldResponse {
  method: string
  rawUrl: string
  pathname: string
  emit: SpanEmitter
  timer: ReturnType<typeof setTimeout>
}

const DEFAULT_LATE_ERROR_WINDOW_MS = 500
const DEFAULT_MAX_TRACKED_REQUESTS = 1024
const SERVER_ERROR_STATUS = 500

function pathnameOf(rawUrl: string): string {
  const queryIndex = rawUrl.search(/[?#]/)
  return queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex)
}

function safeEmit(emit: SpanEmitter, error: SpanError | undefined): void {
  try {
    emit(error)
  } catch {}
}

export class RequestErrorCorrelator {
  private readonly inFlight = new Map<string, TrackedRequest>()
  private readonly held = new Map<string, HeldResponse>()
  private readonly lateErrorWindowMs: number
  private readonly maxTrackedRequests: number

  constructor(options: RequestErrorCorrelatorOptions = {}) {
    this.lateErrorWindowMs = options.lateErrorWindowMs ?? DEFAULT_LATE_ERROR_WINDOW_MS
    this.maxTrackedRequests = options.maxTrackedRequests ?? DEFAULT_MAX_TRACKED_REQUESTS
  }

  get trackedRequestCount(): number {
    return this.inFlight.size
  }

  begin(spanId: string, method: string, rawUrl: string): void {
    while (this.inFlight.size >= this.maxTrackedRequests) {
      const oldestSpanId = this.inFlight.keys().next().value
      if (oldestSpanId === undefined) break
      this.inFlight.delete(oldestSpanId)
    }
    this.inFlight.set(spanId, { method: method.toUpperCase(), rawUrl, pathname: pathnameOf(rawUrl) })
  }

  finish(spanId: string, statusCode: number, emit: SpanEmitter): void {
    const tracked = this.inFlight.get(spanId)
    this.inFlight.delete(spanId)
    if (tracked?.error !== undefined || tracked === undefined || statusCode < SERVER_ERROR_STATUS) {
      safeEmit(emit, tracked?.error)
      return
    }
    const timer = setTimeout(() => {
      this.held.delete(spanId)
      safeEmit(emit, undefined)
    }, this.lateErrorWindowMs)
    const timerWithUnref = timer as unknown as { unref?: () => void }
    timerWithUnref.unref?.()
    this.held.set(spanId, { method: tracked.method, rawUrl: tracked.rawUrl, pathname: tracked.pathname, emit, timer })
  }

  reportError(error: unknown, request: ReportedRequest, activeSpanId: string | null): boolean {
    try {
      const targetSpanId = this.findTarget(request, activeSpanId)
      if (targetSpanId === null) return false
      const spanError = toSpanError(error)
      const heldResponse = this.held.get(targetSpanId)
      if (heldResponse !== undefined) {
        clearTimeout(heldResponse.timer)
        this.held.delete(targetSpanId)
        safeEmit(heldResponse.emit, spanError)
        return true
      }
      const tracked = this.inFlight.get(targetSpanId)
      if (tracked !== undefined && tracked.error === undefined) tracked.error = spanError
      return true
    } catch {
      return false
    }
  }

  private findTarget(request: ReportedRequest, activeSpanId: string | null): string | null {
    if (activeSpanId !== null && (this.held.has(activeSpanId) || this.inFlight.has(activeSpanId))) return activeSpanId
    const method = String(request.method).toUpperCase()
    const rawUrl = String(request.path)
    const pathname = pathnameOf(rawUrl)
    const candidates: Array<Map<string, { method: string; rawUrl: string; pathname: string; error?: SpanError }>> = [
      this.held,
      this.inFlight
    ]
    for (const entries of candidates) {
      const exact = this.firstMatch(entries, (entry) => entry.method === method && entry.rawUrl === rawUrl)
      if (exact !== null) return exact
      const byPathname = this.firstMatch(entries, (entry) => entry.method === method && entry.pathname === pathname)
      if (byPathname !== null) return byPathname
    }
    return null
  }

  private firstMatch<T extends { error?: SpanError }>(
    entries: Map<string, T>,
    predicate: (entry: T) => boolean
  ): string | null {
    let matchedWithError: string | null = null
    for (const [spanId, entry] of entries) {
      if (!predicate(entry)) continue
      if (entry.error === undefined) return spanId
      matchedWithError ??= spanId
    }
    return matchedWithError
  }
}
