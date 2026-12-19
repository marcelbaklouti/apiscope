import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useHashRoute } from '../lib/router'
import { useDashboardStore } from '../lib/store'
import { prefersReducedMotion, usePreferences } from '../lib/preferences'
import { formatMilliseconds, quantile, statusClass, type StatusClass } from '../lib/format'
import type { Span } from '../lib/types'

export const SCOPE_WINDOW_MS = 60000
const PERSISTENCE_MS = 2600
const FAST_FRAME_MS = 66
const IDLE_FRAME_MS = 1000
const MIN_DURATION_MS = 0.5
const MAX_DURATION_MS = 10000
const DECADES = [1, 10, 100, 1000, 10000]
const TRACE_BUCKET_MS = 3000
const TRACE_MIN_SAMPLES = 3
const MIN_TIME_LABEL_SPACING_PX = 64

type ScopeSize = 'hero' | 'compact'

interface ScopeGeometry {
  height: number
  left: number
  right: number
  top: number
  bottom: number
  showTimeLabels: boolean
  labeledDecades: number[]
}

const GEOMETRY: Record<ScopeSize, ScopeGeometry> = {
  hero: { height: 260, left: 52, right: 112, top: 18, bottom: 30, showTimeLabels: true, labeledDecades: DECADES },
  compact: { height: 112, left: 52, right: 112, top: 12, bottom: 12, showTimeLabels: false, labeledDecades: [1, 100, 10000] }
}

interface PlottedPoint {
  x: number
  y: number
  span: Span
}

interface Palette {
  glass: string
  tick: string
  label: string
  text: string
  text2: string
  glow: number
  status: Record<StatusClass, string>
}

function readPalette(): Palette {
  const styles = getComputedStyle(document.documentElement)
  const read = (name: string) => styles.getPropertyValue(name).trim()
  return {
    glass: read('--glass'),
    tick: read('--glass-tick'),
    label: read('--glass-label'),
    text: read('--text'),
    text2: read('--text-2'),
    glow: Number.parseFloat(read('--glow-strength')) || 0,
    status: {
      '2xx': read('--status-2xx'),
      '3xx': read('--status-3xx'),
      '4xx': read('--status-4xx'),
      '5xx': read('--status-5xx')
    }
  }
}

function setLabelFont(context: CanvasRenderingContext2D, weight: number, size: number): void {
  context.font = `${weight} ${size}px "Archivo Variable", system-ui, sans-serif`
  if ('fontStretch' in context) context.fontStretch = 'semi-condensed'
}

function durationToY(durationMs: number, geometry: ScopeGeometry): number {
  const clamped = Math.min(Math.max(durationMs, MIN_DURATION_MS), MAX_DURATION_MS)
  const minLog = Math.log10(MIN_DURATION_MS)
  const maxLog = Math.log10(MAX_DURATION_MS)
  const share = (Math.log10(clamped) - minLog) / (maxLog - minLog)
  const plotHeight = geometry.height - geometry.top - geometry.bottom
  return geometry.top + plotHeight - share * plotHeight
}

function decadeLabel(milliseconds: number): string {
  return milliseconds >= 1000 ? `${milliseconds / 1000} s` : `${milliseconds} ms`
}

function drawMark(context: CanvasRenderingContext2D, x: number, y: number, kind: StatusClass, color: string): void {
  context.fillStyle = color
  context.strokeStyle = color
  if (kind === '5xx') {
    context.beginPath()
    context.moveTo(x, y - 4.2)
    context.lineTo(x + 4.2, y)
    context.lineTo(x, y + 4.2)
    context.lineTo(x - 4.2, y)
    context.closePath()
    context.fill()
    return
  }
  if (kind === '4xx') {
    context.lineWidth = 1.4
    context.beginPath()
    context.arc(x, y, 2.9, 0, Math.PI * 2)
    context.stroke()
    return
  }
  context.beginPath()
  context.arc(x, y, 2, 0, Math.PI * 2)
  context.fill()
}

function drawCursor(
  context: CanvasRenderingContext2D,
  label: string,
  value: number | null,
  geometry: ScopeGeometry,
  width: number,
  color: string,
  labelOffset: number
): void {
  if (value === null) return
  const y = Math.round(durationToY(value, geometry)) + 0.5
  context.save()
  context.strokeStyle = color
  context.globalAlpha = 0.55
  context.setLineDash([2, 5])
  context.beginPath()
  context.moveTo(geometry.left, y)
  context.lineTo(width - geometry.right + 4, y)
  context.stroke()
  context.restore()
  context.fillStyle = color
  setLabelFont(context, 600, 12)
  context.textBaseline = 'middle'
  context.textAlign = 'left'
  context.fillText(`${label} ${formatMilliseconds(value)}`, width - geometry.right + 14, y + labelOffset)
}

function drawTailTrace(
  context: CanvasRenderingContext2D,
  spans: Span[],
  geometry: ScopeGeometry,
  palette: Palette,
  now: number,
  plotRight: number,
  plotWidth: number
): void {
  const bucketCount = Math.ceil(SCOPE_WINDOW_MS / TRACE_BUCKET_MS)
  const buckets: number[][] = Array.from({ length: bucketCount }, () => [])
  for (const span of spans) {
    const age = now - span.timing.start
    if (age < 0 || age > SCOPE_WINDOW_MS) continue
    buckets[Math.min(bucketCount - 1, Math.floor(age / TRACE_BUCKET_MS))]?.push(span.timing.duration)
  }
  context.save()
  context.strokeStyle = palette.text2
  context.lineWidth = 1.25
  context.lineJoin = 'round'
  context.globalAlpha = 0.7
  if (palette.glow > 0) {
    context.shadowColor = palette.text2
    context.shadowBlur = 6 * palette.glow
  }
  context.beginPath()
  let drawing = false
  for (let index = 0; index < bucketCount; index += 1) {
    const samples = buckets[index] ?? []
    if (samples.length < TRACE_MIN_SAMPLES) {
      drawing = false
      continue
    }
    samples.sort((first, second) => first - second)
    const tail = quantile(samples, 0.95)
    if (tail === null) continue
    const x = plotRight - (((index + 0.5) * TRACE_BUCKET_MS) / SCOPE_WINDOW_MS) * plotWidth
    const y = durationToY(tail, geometry)
    if (drawing) context.lineTo(x, y)
    else context.moveTo(x, y)
    drawing = true
  }
  context.stroke()
  context.restore()
}

function render(
  canvas: HTMLCanvasElement,
  spans: Span[],
  geometry: ScopeGeometry,
  palette: Palette,
  now: number,
  animate: boolean,
  selectedSpanId: string | null
): { points: PlottedPoint[]; hasFreshPoints: boolean } {
  const ratio = window.devicePixelRatio || 1
  const width = canvas.clientWidth
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(geometry.height * ratio)) {
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(geometry.height * ratio)
  }
  const context = canvas.getContext('2d')
  if (context === null) return { points: [], hasFreshPoints: false }
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  context.globalCompositeOperation = 'source-over'
  context.globalAlpha = 1
  context.fillStyle = palette.glass
  context.fillRect(0, 0, width, geometry.height)

  const plotRight = width - geometry.right
  const plotWidth = Math.max(plotRight - geometry.left, 1)
  const plotBottom = geometry.height - geometry.bottom

  context.lineWidth = 1
  context.strokeStyle = palette.tick
  context.textBaseline = 'middle'
  setLabelFont(context, 500, 11)
  for (const decade of DECADES) {
    const y = Math.round(durationToY(decade, geometry)) + 0.5
    context.beginPath()
    context.moveTo(geometry.left - 6, y)
    context.lineTo(geometry.left, y)
    context.stroke()
    if (geometry.labeledDecades.includes(decade)) {
      context.fillStyle = palette.label
      context.textAlign = 'right'
      context.fillText(decadeLabel(decade), geometry.left - 10, y)
    }
  }
  context.beginPath()
  context.moveTo(geometry.left + 0.5, geometry.top)
  context.lineTo(geometry.left + 0.5, plotBottom)
  context.stroke()

  const pixelsPerTenSeconds = plotWidth / (SCOPE_WINDOW_MS / 10000)
  const labelStepSeconds = pixelsPerTenSeconds >= MIN_TIME_LABEL_SPACING_PX ? 10 : pixelsPerTenSeconds * 2 >= MIN_TIME_LABEL_SPACING_PX ? 20 : 30
  for (let secondsAgo = 0; secondsAgo <= SCOPE_WINDOW_MS / 1000; secondsAgo += 10) {
    const x = Math.round(plotRight - (secondsAgo / (SCOPE_WINDOW_MS / 1000)) * plotWidth) + 0.5
    context.beginPath()
    context.moveTo(x, plotBottom + 2)
    context.lineTo(x, plotBottom + 6)
    context.stroke()
    if (geometry.showTimeLabels && secondsAgo % labelStepSeconds === 0) {
      context.fillStyle = palette.label
      context.textAlign = 'center'
      context.fillText(secondsAgo === 0 ? 'now' : `${secondsAgo} s ago`, x, plotBottom + 17)
    }
  }

  const points: PlottedPoint[] = []
  const durations: number[] = []
  let hasFreshPoints = false
  const fresh: Array<{ point: PlottedPoint; freshness: number; kind: StatusClass }> = []

  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const span = spans[index]
    if (span === undefined) continue
    const age = now - span.timing.start
    if (age < 0 || age > SCOPE_WINDOW_MS) continue
    const x = plotRight - (age / SCOPE_WINDOW_MS) * plotWidth
    const y = durationToY(span.timing.duration, geometry)
    const point = { x, y, span }
    points.push(point)
    durations.push(span.timing.duration)
    const kind = statusClass(span.statusCode)
    const freshness = animate ? 1 - age / PERSISTENCE_MS : 0
    if (freshness > 0) {
      hasFreshPoints = true
      fresh.push({ point, freshness, kind })
    }
    context.globalAlpha = 0.4 + 0.45 * (1 - age / SCOPE_WINDOW_MS)
    drawMark(context, x, y, kind, palette.status[kind])
  }
  context.globalAlpha = 1

  drawTailTrace(context, spans, geometry, palette, now, plotRight, plotWidth)

  if (fresh.length > 0) {
    context.globalCompositeOperation = palette.glow > 0 ? 'lighter' : 'source-over'
    for (const { point, freshness, kind } of fresh) {
      const color = palette.status[kind]
      if (palette.glow > 0) {
        const radius = 4 + 10 * freshness
        const halo = context.createRadialGradient(point.x, point.y, 0, point.x, point.y, radius)
        halo.addColorStop(0, color)
        halo.addColorStop(1, 'transparent')
        context.globalAlpha = 0.45 * freshness * palette.glow
        context.fillStyle = halo
        context.beginPath()
        context.arc(point.x, point.y, radius, 0, Math.PI * 2)
        context.fill()
      }
      context.globalAlpha = 1
      drawMark(context, point.x, point.y, kind, color)
    }
    context.globalCompositeOperation = 'source-over'
  }
  context.globalAlpha = 1

  const selected = selectedSpanId === null ? undefined : points.find((point) => point.span.id === selectedSpanId)
  if (selected !== undefined) {
    context.strokeStyle = palette.text
    context.lineWidth = 1.5
    context.beginPath()
    context.arc(selected.x, selected.y, 7.5, 0, Math.PI * 2)
    context.stroke()
    context.globalAlpha = 0.4
    context.beginPath()
    context.moveTo(selected.x, geometry.top)
    context.lineTo(selected.x, selected.y - 10)
    context.moveTo(selected.x, selected.y + 10)
    context.lineTo(selected.x, plotBottom)
    context.stroke()
    context.globalAlpha = 1
  }

  durations.sort((first, second) => first - second)
  const p50 = quantile(durations, 0.5)
  const p95 = quantile(durations, 0.95)
  const cursorsCollide = p50 !== null && p95 !== null && Math.abs(durationToY(p95, geometry) - durationToY(p50, geometry)) < 15
  drawCursor(context, 'p50', p50, geometry, width, palette.label, cursorsCollide ? 8 : 0)
  drawCursor(context, 'p95', p95, geometry, width, palette.text2, cursorsCollide ? -8 : 0)

  return { points, hasFreshPoints }
}

export interface TrafficReadouts {
  requestsPerMinute: number
  serverErrors: number
  errorShare: number | null
  p50: number | null
  p95: number | null
  counts: Record<StatusClass, number>
}

export function useTrafficReadouts(): TrafficReadouts {
  const spans = useDashboardStore((state) => state.spans)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const interval = setInterval(() => setTick((value) => value + 1), 5000)
    return () => clearInterval(interval)
  }, [])
  return useMemo(() => {
    const now = Date.now()
    const recent = spans.filter((span) => now - span.timing.start >= 0 && now - span.timing.start <= SCOPE_WINDOW_MS)
    const durations = recent.map((span) => span.timing.duration).sort((first, second) => first - second)
    const counts: Record<StatusClass, number> = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 }
    for (const span of recent) counts[statusClass(span.statusCode)] += 1
    return {
      requestsPerMinute: recent.length,
      serverErrors: counts['5xx'],
      errorShare: recent.length === 0 ? null : counts['5xx'] / recent.length,
      p50: quantile(durations, 0.5),
      p95: quantile(durations, 0.95),
      counts
    }
  }, [spans, tick])
}

export function Scope({ size }: { size: ScopeSize }): ReactNode {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const pointsRef = useRef<PlottedPoint[]>([])
  const spans = useDashboardStore((state) => state.spans)
  const theme = usePreferences((state) => state.theme)
  const glow = usePreferences((state) => state.glow)
  const { navigate, segments } = useHashRoute()
  const selectedSpanId = segments[0] === 'requests' ? ((segments[1] === 'run' ? segments[3] : segments[1]) ?? null) : null
  const [hover, setHover] = useState<PlottedPoint | null>(null)
  const geometry = GEOMETRY[size]

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const palette = readPalette()
    const animate = glow === 'on' && !prefersReducedMotion()
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    const frame = () => {
      if (stopped) return
      if (!document.hidden) {
        const result = render(canvas, spans, geometry, palette, Date.now(), animate, selectedSpanId)
        pointsRef.current = result.points
        timer = setTimeout(frame, result.hasFreshPoints ? FAST_FRAME_MS : IDLE_FRAME_MS)
      } else {
        timer = setTimeout(frame, IDLE_FRAME_MS)
      }
    }
    frame()
    const resizeObserver = new ResizeObserver(() => {
      pointsRef.current = render(canvas, spans, geometry, palette, Date.now(), false, selectedSpanId).points
    })
    resizeObserver.observe(canvas)
    return () => {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      resizeObserver.disconnect()
    }
  }, [spans, geometry, theme, glow, selectedSpanId])

  const pointAt = (event: MouseEvent<HTMLCanvasElement>): PlottedPoint | null => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const pointerX = event.clientX - bounds.left
    const pointerY = event.clientY - bounds.top
    let nearest: PlottedPoint | null = null
    let nearestDistance = 10
    for (const point of pointsRef.current) {
      const distance = Math.hypot(point.x - pointerX, point.y - pointerY)
      if (distance < nearestDistance) {
        nearest = point
        nearestDistance = distance
      }
    }
    return nearest
  }

  const hoverWidth = canvasRef.current?.clientWidth ?? 0

  return (
    <div className="glass scope" data-size={size}>
      <canvas
        ref={canvasRef}
        className="scope-canvas"
        style={{ height: geometry.height }}
        onClick={(event) => {
          const point = pointAt(event)
          if (point !== null) navigate(`/requests/${point.span.id}`)
        }}
        onMouseMove={(event) => setHover(pointAt(event))}
        onMouseLeave={() => setHover(null)}
        data-hovering={hover !== null}
        role="img"
        aria-label="request latency over the last minute"
        data-testid="latency-strip"
      />
      {hover !== null && (
        <div
          className="scope-readout"
          data-testid="latency-strip-tooltip"
          style={{
            left: Math.min(Math.max(hover.x + 14, 4), Math.max(hoverWidth - 300, 4)),
            top: Math.min(Math.max(hover.y - 16, 4), geometry.height - 40)
          }}
        >
          <span className="method">{hover.span.method}</span>
          <span className="path">{hover.span.actualPath}</span>
          <span className="figure" data-status={statusClass(hover.span.statusCode)}>
            {hover.span.statusCode}
          </span>
          <span className="figure">{formatMilliseconds(hover.span.timing.duration)}</span>
        </div>
      )}
    </div>
  )
}
