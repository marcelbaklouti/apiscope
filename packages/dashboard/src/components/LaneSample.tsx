import type { ReactNode } from 'react'
import { requestSignal } from '../lib/format'
import { durationShare } from '../lib/lanes'
import type { Span } from '../lib/types'
import { useSlowRequestMs } from './Signal'

const STROKE_SPACING = 4
const SAMPLE_SIZE = 40
const RISE = 20
const FALL = 7

export function LaneSample({ spans }: { spans: Span[] }): ReactNode {
  const slowRequestMs = useSlowRequestMs()
  const sample = spans.slice(0, SAMPLE_SIZE).reverse()
  if (sample.length === 0) return null
  const width = SAMPLE_SIZE * STROKE_SPACING
  return (
    <svg className="lane-sample" width={width} height={RISE + FALL + 2} viewBox={`0 0 ${width} ${RISE + FALL + 2}`} aria-hidden="true">
      <line className="lane-sample-base" x1="0" x2={width} y1={RISE + 0.5} y2={RISE + 0.5} />
      {sample.map((span, index) => {
        const signal = requestSignal(span.statusCode, span.timing.duration, slowRequestMs)
        const x = (SAMPLE_SIZE - sample.length + index) * STROKE_SPACING + 2
        const tip = signal === 'server' ? RISE + FALL : RISE - Math.max(2, durationShare(span.timing.duration) * RISE)
        return <line key={span.id} className="lane-sample-stroke" data-signal={signal} x1={x} x2={x} y1={RISE} y2={tip} />
      })}
    </svg>
  )
}
