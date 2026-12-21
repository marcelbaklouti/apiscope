import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { routeDetailPath, useHashRoute } from '../lib/router'
import { useDashboardStore } from '../lib/store'
import { prefersReducedMotion, usePreferences } from '../lib/preferences'
import { formatMilliseconds, quantile, requestSignal, type Signal } from '../lib/format'
import { durationShare, lanesOf, type Lane } from '../lib/lanes'
import type { Span } from '../lib/types'
import { Duration, SignalText, StatusCode, useSlowRequestMs } from './Signal'

export const SCOPE_WINDOW_MS = 60000
const FRESH_MS = 1400
const FAST_FRAME_MS = 50
const IDLE_FRAME_MS = 500
const MAX_LANES = 5
const REFRESH_READOUTS_MS = 2000
const NARROW_WIDTH_PX = 760
const HIT_DISTANCE_PX = 8

interface LaneGeometry {
  laneHeight: number
  baseline: number
  rise: number
  fall: number
}

const WIDE_LANE: LaneGeometry = { laneHeight: 70, baseline: 48, rise: 46, fall: 14 }
const NARROW_LANE: LaneGeometry = { laneHeight: 86, baseline: 64, rise: 38, fall: 13 }

interface PlottedStroke {
  x: number
  tip: number
  laneIndex: number
  span: Span
}

interface Palette {
  line: string
  strong: string
  signals: Record<Signal, string>
}

function readPalette(canvas: HTMLCanvasElement): Palette {
  const styles = getComputedStyle(canvas)
  const read = (name: string) => styles.getPropertyValue(name).trim()
  return {
    line: read('--grid'),
    strong: read('--text'),
    signals: { ok: read('--ok'), slow: read('--warn'), client: read('--warn'), server: read('--fail') }
  }
}

function drawHead(context: CanvasRenderingContext2D, x: number, y: number, signal: Signal): void {
  context.beginPath()
  if (signal === 'server') {
    context.moveTo(x, y - 5)
    context.lineTo(x + 5, y)
    context.lineTo(x, y + 5)
    context.lineTo(x - 5, y)
    context.closePath()
    context.fill()
  } else if (signal === 'slow') {
    context.moveTo(x, y - 4)
    context.lineTo(x + 4.5, y + 4)
    context.lineTo(x - 4.5, y + 4)
    context.closePath()
    context.fill()
  } else if (signal === 'client') {
    context.lineWidth = 2
    context.arc(x, y, 3.2, 0, Math.PI * 2)
    context.stroke()
  }
}

function render(
  canvas: HTMLCanvasElement,
  lanes: Lane[],
  geometry: LaneGeometry,
  palette: Palette,
  now: number,
  animate: boolean,
  selectedSpanId: string | null,
  slowRequestMs: number
): { strokes: PlottedStroke[]; hasFreshStrokes: boolean } {
  const ratio = window.devicePixelRatio || 1
  const width = canvas.clientWidth
  const height = lanes.length * geometry.laneHeight
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
  }
  const context = canvas.getContext('2d')
  if (context === null) return { strokes: [], hasFreshStrokes: false }
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  context.clearRect(0, 0, width, height)
  context.lineCap = 'butt'

  const strokes: PlottedStroke[] = []
  let hasFreshStrokes = false
  const plotWidth = Math.max(width - 12, 1)
  lanes.forEach((lane, laneIndex) => {
    const baseline = laneIndex * geometry.laneHeight + geometry.baseline
    context.globalAlpha = 1
    context.strokeStyle = palette.line
    context.lineWidth = 1
    context.beginPath()
    context.moveTo(0, baseline + 0.5)
    context.lineTo(width, baseline + 0.5)
    context.stroke()
    for (let index = lane.spans.length - 1; index >= 0; index -= 1) {
      const span = lane.spans[index]
      if (span === undefined) continue
      const age = now - span.timing.start
      if (age < 0 || age > SCOPE_WINDOW_MS) continue
      const signal = requestSignal(span.statusCode, span.timing.duration, slowRequestMs)
      const freshness = animate ? Math.max(0, 1 - age / FRESH_MS) : 0
      if (freshness > 0) hasFreshStrokes = true
      const x = 6 + (1 - age / SCOPE_WINDOW_MS) * plotWidth
      const tip = signal === 'server' ? baseline + geometry.fall : baseline - Math.max(3, durationShare(span.timing.duration) * geometry.rise)
      const isSelected = span.id === selectedSpanId
      context.globalAlpha = signal === 'ok' ? 0.75 + 0.25 * freshness : 1
      context.strokeStyle = palette.signals[signal]
      context.fillStyle = palette.signals[signal]
      context.lineWidth = (isSelected ? 4 : 2) + 3 * freshness
      context.beginPath()
      context.moveTo(x, baseline)
      context.lineTo(x, signal === 'client' ? tip + 3 : tip)
      context.stroke()
      drawHead(context, x, tip, signal)
      if (isSelected) {
        context.globalAlpha = 1
        context.strokeStyle = palette.strong
        context.lineWidth = 1.5
        const top = Math.min(tip, baseline) - 6
        const bottom = Math.max(tip, baseline) + 6
        context.strokeRect(x - 8, top, 16, bottom - top)
      }
      strokes.push({ x, tip, laneIndex, span })
    }
  })
  context.globalAlpha = 1
  return { strokes, hasFreshStrokes }
}

function recentSpans(spans: Span[], now: number): Span[] {
  return spans.filter((span) => now - span.timing.start >= 0 && now - span.timing.start <= SCOPE_WINDOW_MS)
}

function useTick(): number {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const interval = setInterval(() => setTick((value) => value + 1), REFRESH_READOUTS_MS)
    return () => clearInterval(interval)
  }, [])
  return tick
}

export interface TrafficReadouts {
  requestsPerMinute: number
  serverErrors: number
  errorShare: number | null
  p50: number | null
  p95: number | null
  counts: Record<Signal, number>
}

function readoutsOf(spans: Span[], slowRequestMs: number): TrafficReadouts {
  const durations = spans.map((span) => span.timing.duration).sort((first, second) => first - second)
  const counts: Record<Signal, number> = { ok: 0, slow: 0, client: 0, server: 0 }
  for (const span of spans) counts[requestSignal(span.statusCode, span.timing.duration, slowRequestMs)] += 1
  return {
    requestsPerMinute: spans.length,
    serverErrors: counts.server,
    errorShare: spans.length === 0 ? null : counts.server / spans.length,
    p50: quantile(durations, 0.5),
    p95: quantile(durations, 0.95),
    counts
  }
}

export function useTrafficReadouts(): TrafficReadouts {
  const spans = useDashboardStore((state) => state.spans)
  const slowRequestMs = useSlowRequestMs()
  const tick = useTick()
  return useMemo(() => readoutsOf(recentSpans(spans, Date.now()), slowRequestMs), [spans, tick, slowRequestMs])
}

function useIsNarrow(): boolean {
  const query = `(max-width: ${NARROW_WIDTH_PX}px)`
  const [isNarrow, setIsNarrow] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const media = window.matchMedia(query)
    const update = () => setIsNarrow(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [query])
  return isNarrow
}

function useSelection(): { spanId: string | null; method: string | null; pattern: string | null } {
  const { segments } = useHashRoute()
  const [area, second, third, fourth] = segments
  if (area === 'requests') return { spanId: (second === 'run' ? fourth : second) ?? null, method: null, pattern: null }
  if (area === 'routes' && second !== undefined && third !== undefined) {
    return { spanId: null, method: decodeURIComponent(second), pattern: decodeURIComponent(third) }
  }
  return { spanId: null, method: null, pattern: null }
}

function LaneLabel({ lane, row }: { lane: Lane; row: number }): ReactNode {
  if (lane.method === null || lane.pattern === null) {
    return (
      <span className="lane-label" style={{ gridRow: row }}>
        {lane.method !== null && <span className="method">{lane.method}</span>} {lane.label}
      </span>
    )
  }
  return (
    <a className="lane-label" style={{ gridRow: row }} href={`#${routeDetailPath(lane.method, lane.pattern)}`} title={`${lane.method} ${lane.pattern}`}>
      <span className="method">{lane.method}</span> <span className="path">{lane.pattern}</span>
    </a>
  )
}

function LaneReadout({ lane, row, slowRequestMs }: { lane: Lane; row: number; slowRequestMs: number }): ReactNode {
  const readouts = readoutsOf(lane.spans, slowRequestMs)
  if (readouts.requestsPerMinute === 0) return <span className="lane-readout" style={{ gridRow: row }}>no requests</span>
  return (
    <span className="lane-readout" style={{ gridRow: row }}>
      {readouts.counts.server > 0 && <SignalText signal="server">{readouts.counts.server} failed</SignalText>}
      {readouts.p95 !== null && <Duration milliseconds={readouts.p95} />}
    </span>
  )
}

export function Scope({ size }: { size: 'hero' | 'compact' }): ReactNode {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const strokesRef = useRef<PlottedStroke[]>([])
  const spans = useDashboardStore((state) => state.spans)
  const theme = usePreferences((state) => state.theme)
  const glow = usePreferences((state) => state.glow)
  const slowRequestMs = useSlowRequestMs()
  const selection = useSelection()
  const { navigate } = useHashRoute()
  const tick = useTick()
  const [hover, setHover] = useState<PlottedStroke | null>(null)
  const geometry = useIsNarrow() ? NARROW_LANE : WIDE_LANE

  const lanes = useMemo((): Lane[] => {
    const recent = recentSpans(spans, Date.now())
    if (selection.method !== null && selection.pattern !== null) {
      const laneSpans = recent.filter((span) => span.method === selection.method && span.routePattern === selection.pattern)
      return [{ key: 'route', method: selection.method, pattern: selection.pattern, label: selection.pattern, spans: laneSpans }]
    }
    const everyRoute: Lane = { key: 'all', method: null, pattern: null, label: 'All routes', spans: recent }
    if (size === 'compact') return [everyRoute]
    const routeLanes = lanesOf(recent, MAX_LANES, slowRequestMs)
    return routeLanes.length === 0 ? [everyRoute] : routeLanes
  }, [spans, tick, size, slowRequestMs, selection.method, selection.pattern])

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const palette = readPalette(canvas)
    const animate = glow === 'on' && !prefersReducedMotion()
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    const draw = (isAnimated: boolean) => {
      const result = render(canvas, lanes, geometry, palette, Date.now(), isAnimated, selection.spanId, slowRequestMs)
      strokesRef.current = result.strokes
      return result.hasFreshStrokes
    }
    const frame = () => {
      if (stopped) return
      const hasFreshStrokes = document.hidden ? false : draw(animate)
      timer = setTimeout(frame, hasFreshStrokes ? FAST_FRAME_MS : IDLE_FRAME_MS)
    }
    frame()
    const resizeObserver = new ResizeObserver(() => draw(false))
    resizeObserver.observe(canvas)
    return () => {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      resizeObserver.disconnect()
    }
  }, [lanes, geometry, theme, glow, selection.spanId, slowRequestMs])

  const strokeAt = (event: MouseEvent<HTMLCanvasElement>): PlottedStroke | null => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const pointerX = event.clientX - bounds.left
    const pointerY = event.clientY - bounds.top
    const laneIndex = Math.floor(pointerY / geometry.laneHeight)
    let nearest: PlottedStroke | null = null
    let nearestDistance = Number.POSITIVE_INFINITY
    for (const stroke of strokesRef.current) {
      if (stroke.laneIndex !== laneIndex || Math.abs(stroke.x - pointerX) > HIT_DISTANCE_PX) continue
      const distance = Math.abs(stroke.x - pointerX) + Math.abs(stroke.tip - pointerY) * 0.2
      if (distance < nearestDistance) {
        nearest = stroke
        nearestDistance = distance
      }
    }
    return nearest
  }

  const canvasWidth = canvasRef.current?.clientWidth ?? 0

  return (
    <div className="scope" data-size={size}>
      <div className="lanes" style={{ gridTemplateRows: `repeat(${lanes.length}, ${geometry.laneHeight}px)` }}>
        {lanes.map((lane, index) => (
          <div key={lane.key} className="lane" data-testid="scope-lane">
            <LaneLabel lane={lane} row={index + 1} />
            <LaneReadout lane={lane} row={index + 1} slowRequestMs={slowRequestMs} />
          </div>
        ))}
        <div className="lanes-plot" style={{ gridRow: `1 / span ${lanes.length}` }}>
          <canvas
            ref={canvasRef}
            className="scope-canvas"
            style={{ height: lanes.length * geometry.laneHeight }}
            onClick={(event) => {
              const stroke = strokeAt(event)
              if (stroke !== null) navigate(`/requests/${stroke.span.id}`)
            }}
            onMouseMove={(event) => setHover(strokeAt(event))}
            onMouseLeave={() => setHover(null)}
            data-hovering={hover !== null}
            role="img"
            aria-label="requests of the last minute, one line per route. Strokes up were answered, taller means slower. Strokes down failed."
            data-testid="latency-strip"
          />
          {hover !== null && (
            <div
              className="scope-readout"
              data-testid="latency-strip-tooltip"
              style={{
                left: Math.min(Math.max(hover.x + 14, 4), Math.max(canvasWidth - 320, 4)),
                top: hover.laneIndex * geometry.laneHeight + 4
              }}
            >
              <span className="method">{hover.span.method}</span>
              <span className="path">{hover.span.actualPath}</span>
              <StatusCode code={hover.span.statusCode} />
              <span className="figure">{formatMilliseconds(hover.span.timing.duration)}</span>
            </div>
          )}
        </div>
        <div className="lane-times" aria-hidden="true">
          <span>1 min ago</span>
          <span>30 s ago</span>
          <span>now</span>
        </div>
        <span className="lane-readout-caption" aria-hidden="true">
          slowest 5%
        </span>
      </div>
    </div>
  )
}
