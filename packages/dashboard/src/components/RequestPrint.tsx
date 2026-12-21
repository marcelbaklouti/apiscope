import { useEffect, useId, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { formatMilliseconds, requestSignal } from '../lib/format'
import { durationShare } from '../lib/lanes'
import type { Child, Span, SpanDetail } from '../lib/types'
import { useSlowRequestMs } from './Signal'

const SHORTEST_LINE_SHARE = 0.14

function describe(span: Span, childSpans: Child[]): string {
  const databaseCalls = childSpans.filter((child) => child.kind === 'db').length
  const httpCalls = childSpans.length - databaseCalls
  return `${span.method} ${span.actualPath} answered ${span.statusCode} after ${formatMilliseconds(span.timing.duration)} with ${databaseCalls} database and ${httpCalls} HTTP calls`
}

export function RequestPrint({ span, childSpans, scale }: { span: Span; childSpans: Child[]; scale: 'relative' | 'full' }): ReactNode {
  const signal = requestSignal(span.statusCode, span.timing.duration, useSlowRequestMs())
  const total = Math.max(span.timing.duration, 0.001)
  const lineShare = scale === 'full' ? 1 : SHORTEST_LINE_SHARE + (1 - SHORTEST_LINE_SHARE) * durationShare(span.timing.duration)
  return (
    <span className="print" data-scale={scale} data-signal-end={signal} role="img" aria-label={describe(span, childSpans)} data-testid="request-print">
      <span className="print-line" style={{ width: `calc((100% - 12px) * ${lineShare})` }}>
        {childSpans.map((child) => {
          const start = Math.min(Math.max((child.timing.start - span.timing.start) / total, 0), 1)
          const length = Math.min(child.timing.duration / total, 1 - start)
          return <span key={child.id} className="print-call" data-kind={child.kind} style={{ left: `${start * 100}%`, width: `${length * 100}%` }} />
        })}
        <span className="print-end" data-signal={signal} />
      </span>
    </span>
  )
}

export function EvidencePrint({ spanId }: { spanId: string | undefined }): ReactNode {
  const [firstSpanId] = useState(spanId)
  const [detail, setDetail] = useState<SpanDetail | null>(null)
  const captionId = useId()
  useEffect(() => {
    if (firstSpanId === undefined) return
    let cancelled = false
    void api
      .spanById(firstSpanId)
      .then((result) => {
        if (!cancelled) setDetail(result)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [firstSpanId])
  if (detail === null) return <span className="evidence-print" />
  return (
    <a className="evidence-print" href={`#/requests/${detail.span.id}`} aria-labelledby={captionId}>
      <RequestPrint span={detail.span} childSpans={detail.childSpans} scale="relative" />
      <span className="evidence-print-caption" id={captionId}>
        One of them, {formatMilliseconds(detail.span.timing.duration)}
      </span>
    </a>
  )
}
