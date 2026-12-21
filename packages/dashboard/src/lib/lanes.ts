import { requestSignal, type Signal } from './format'
import type { Span } from './types'

const SHORTEST_MS = 1
const LONGEST_MS = 10000

export interface Lane {
  key: string
  method: string | null
  pattern: string | null
  label: string
  spans: Span[]
}

export function durationShare(durationMs: number): number {
  const clamped = Math.min(Math.max(durationMs, SHORTEST_MS), LONGEST_MS)
  return Math.log10(clamped / SHORTEST_MS) / Math.log10(LONGEST_MS / SHORTEST_MS)
}

function laneKey(span: Span): string {
  return JSON.stringify([span.method, span.routePattern])
}

function attentionOf(spans: Span[], slowRequestMs: number): number {
  const weights: Record<Signal, number> = { server: 1000, slow: 100, client: 10, ok: 1 }
  return spans.reduce((total, span) => total + weights[requestSignal(span.statusCode, span.timing.duration, slowRequestMs)], 0)
}

export function lanesOf(spans: Span[], limit: number, slowRequestMs: number): Lane[] {
  const byRoute = new Map<string, Span[]>()
  for (const span of spans) {
    const key = laneKey(span)
    const known = byRoute.get(key)
    if (known === undefined) byRoute.set(key, [span])
    else known.push(span)
  }
  const ranked = [...byRoute.entries()].sort((first, second) => attentionOf(second[1], slowRequestMs) - attentionOf(first[1], slowRequestMs))
  const shown = ranked.length <= limit ? ranked : ranked.slice(0, limit - 1)
  const rest = ranked.slice(shown.length)
  const lanes = shown
    .map(([key, laneSpans]): Lane => {
      const method = laneSpans[0]?.method ?? ''
      const pattern = laneSpans[0]?.routePattern ?? null
      return { key, method, pattern, label: pattern ?? 'no route matched', spans: laneSpans }
    })
    .sort((first, second) => first.label.localeCompare(second.label) || (first.method ?? '').localeCompare(second.method ?? ''))
  if (rest.length > 0) {
    lanes.push({ key: 'rest', method: null, pattern: null, label: `${rest.length} more routes`, spans: rest.flatMap((entry) => entry[1]) })
  }
  return lanes
}
