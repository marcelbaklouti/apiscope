import type { ReactNode } from 'react'
import { useHashRoute } from '../lib/router'
import { useDashboardStore } from '../lib/store'
import type { Signal } from '../lib/format'
import type { SpanQuery } from '../lib/types'
import { useTrafficReadouts } from './Scope'
import { useSlowRequestMs } from './Signal'

function labelFor(signal: Signal, count: number): string {
  if (signal === 'ok') return 'ok'
  if (signal === 'slow') return 'slow'
  const plural = count === 1 ? '' : 's'
  return signal === 'client' ? `client error${plural}` : `server error${plural}`
}

export function TrafficSummary(): ReactNode {
  const { counts } = useTrafficReadouts()
  const slowRequestMs = useSlowRequestMs()
  const setRequestFilterPrefill = useDashboardStore((state) => state.setRequestFilterPrefill)
  const { navigate } = useHashRoute()
  const queries: Array<{ signal: Signal; query: SpanQuery; hint: string }> = [
    { signal: 'server', query: { errors: true }, hint: 'Status 500 and above' },
    { signal: 'client', query: { status: '4xx' }, hint: 'Status 400 to 499' },
    { signal: 'slow', query: { minDurationMs: String(slowRequestMs) }, hint: `Took ${slowRequestMs} ms or longer` },
    { signal: 'ok', query: {}, hint: 'Answered without an error and in time' }
  ]
  return (
    <div className="traffic-summary" data-testid="traffic-summary" role="group" aria-label="requests in the last minute by state">
      <span className="traffic-summary-title">Last minute</span>
      {queries.map(({ signal, query, hint }) => (
        <button
          key={signal}
          type="button"
          className="traffic-count"
          data-signal={signal}
          data-empty={counts[signal] === 0}
          title={hint}
          onClick={() => {
            setRequestFilterPrefill(query)
            navigate('/requests')
          }}
        >
          <span className="figure">{counts[signal].toLocaleString()}</span> {labelFor(signal, counts[signal])}
        </button>
      ))}
      <span className="stroke-guide">Each stroke is a request. Up: answered, taller is slower. Down: failed.</span>
    </div>
  )
}
