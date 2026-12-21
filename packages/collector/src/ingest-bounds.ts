import {
  APP_NAME_MAX_LENGTH,
  boundChildSpan,
  boundRequestSpan,
  boundRouteEntry,
  boundText,
  SHORT_TEXT_MAX_LENGTH,
  type CapturedPayload,
  type ChildSpan,
  type DecodeError,
  type RequestSpan,
  type RouteRegistryEntry
} from '@apiscope/core'
import { CLOCK_SKEW_TOLERANCE_MS, MAX_CLOCK_SKEW_MS } from './store-limits'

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

export function clockSkewOf(spans: RequestSpan[], childSpans: ChildSpan[], now: number): number {
  let latestStart = now
  for (const entries of [spans, childSpans]) {
    for (const { timing } of entries) {
      if (timing.start > latestStart && timing.start <= now + MAX_CLOCK_SKEW_MS) latestStart = timing.start
    }
  }
  const skew = latestStart - now
  return skew > CLOCK_SKEW_TOLERANCE_MS ? skew : 0
}

function correctedStart<Span extends RequestSpan | ChildSpan>(span: Span, now: number, clockSkew: number): Span {
  const start = span.timing.start > now + MAX_CLOCK_SKEW_MS ? now : span.timing.start - clockSkew
  return start === span.timing.start ? span : { ...span, timing: { ...span.timing, start } }
}

export function boundSpanForIngest(span: RequestSpan, now: number, clockSkew: number): RequestSpan {
  const bounded = correctedStart(boundRequestSpan(span), now, clockSkew)
  if (bounded.request !== undefined) bounded.request = boundHeaderTotal(bounded.request)
  if (bounded.response !== undefined) bounded.response = boundHeaderTotal(bounded.response)
  return bounded
}

export function boundChildSpanForIngest(childSpan: ChildSpan, now: number, clockSkew: number): ChildSpan {
  return correctedStart(boundChildSpan(childSpan), now, clockSkew)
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
  return boundText(appName, APP_NAME_MAX_LENGTH)
}

export function boundLabel(label: string): string {
  return boundText(label, SHORT_TEXT_MAX_LENGTH)
}

export function boundDecodeError(error: DecodeError): DecodeError {
  if (error.kind !== 'version-mismatch') return error
  const { received } = error
  if (received === undefined || received === null || typeof received === 'number' || typeof received === 'boolean') return error
  return { ...error, received: typeof received === 'string' ? received.slice(0, ECHOED_VERSION_MAX_LENGTH) : typeof received }
}
