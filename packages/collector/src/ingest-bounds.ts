import {
  APP_NAME_MAX_LENGTH,
  boundChildSpan,
  boundRequestSpan,
  boundRouteEntry,
  SHORT_TEXT_MAX_LENGTH,
  type CapturedPayload,
  type ChildSpan,
  type DecodeError,
  type RequestSpan,
  type RouteRegistryEntry
} from '@apiscope/core'
import { FUTURE_START_TOLERANCE_MS } from './store-limits'

const PAYLOAD_HEADERS_MAX_LENGTH = 64 * 1024
const ECHOED_VERSION_MAX_LENGTH = 64

function headersLength(headers: Record<string, string>): number {
  let length = 0
  for (const name in headers) length += name.length + (headers[name]?.length ?? 0)
  return length
}

function boundHeaderTotal(payload: CapturedPayload): CapturedPayload {
  if (headersLength(payload.headers) <= PAYLOAD_HEADERS_MAX_LENGTH) return payload
  let remainingLength = PAYLOAD_HEADERS_MAX_LENGTH
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(payload.headers)) {
    const headerLength = name.length + value.length
    if (headerLength > remainingLength) continue
    headers[name] = value
    remainingLength -= headerLength
  }
  return { ...payload, headers, truncated: true }
}

function clampedStart<Span extends RequestSpan | ChildSpan>(span: Span, now: number): Span {
  if (span.timing.start <= now + FUTURE_START_TOLERANCE_MS) return span
  return { ...span, timing: { ...span.timing, start: now } }
}

export function boundSpanForIngest(span: RequestSpan, now: number): RequestSpan {
  const bounded = clampedStart(boundRequestSpan(span), now)
  if (bounded.request !== undefined) bounded.request = boundHeaderTotal(bounded.request)
  if (bounded.response !== undefined) bounded.response = boundHeaderTotal(bounded.response)
  return bounded
}

export function boundChildSpanForIngest(childSpan: ChildSpan, now: number): ChildSpan {
  return clampedStart(boundChildSpan(childSpan), now)
}

export function withoutInvalidEntries<Entry>(entries: Entry[], validate: (entry: unknown) => unknown[]): Entry[] {
  return entries.filter((entry) => validate(entry).length === 0)
}

export function uniqueById<Entry extends { id: string }>(entries: Entry[]): Entry[] {
  const latestById = new Map<string, Entry>()
  for (const entry of entries) latestById.set(entry.id, entry)
  return latestById.size === entries.length ? entries : [...latestById.values()]
}

export function boundRoutes(routes: RouteRegistryEntry[]): RouteRegistryEntry[] {
  const routesByKey = new Map<string, RouteRegistryEntry>()
  for (const route of routes) {
    const bounded = boundRouteEntry(route)
    routesByKey.set(`${bounded.method}\u0000${bounded.pattern}`, bounded)
  }
  return [...routesByKey.values()]
}

export function boundAppName(appName: string): string {
  return appName.slice(0, APP_NAME_MAX_LENGTH)
}

export function boundLabel(label: string): string {
  return label.slice(0, SHORT_TEXT_MAX_LENGTH)
}

export function boundDecodeError(error: DecodeError): DecodeError {
  if (error.kind !== 'version-mismatch') return error
  const { received } = error
  if (received === undefined || received === null || typeof received === 'number' || typeof received === 'boolean') return error
  return { ...error, received: typeof received === 'string' ? received.slice(0, ECHOED_VERSION_MAX_LENGTH) : typeof received }
}
