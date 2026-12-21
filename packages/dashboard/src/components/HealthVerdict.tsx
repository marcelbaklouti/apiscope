import type { ReactNode } from 'react'
import type { Finding } from '../lib/types'
import { formatMilliseconds } from '../lib/format'
import type { TrafficReadouts } from './Scope'
import { SignalText } from './Signal'

export interface HealthVerdictProps {
  findings: Finding[]
  readouts: TrafficReadouts
  appLabel: string
}

function headline(findings: Finding[]): string {
  if (findings.length === 0) return 'Nothing to fix'
  const urgent = findings.filter((finding) => finding.severity === 'critical').length
  const noun = findings.length === 1 ? 'thing' : 'things'
  if (urgent === 0) return `${findings.length} ${noun} worth fixing`
  if (urgent === findings.length) return `${findings.length} ${noun} to fix now`
  return `${findings.length} ${noun} to fix, ${urgent} of them now`
}

function trafficSentence(readouts: TrafficReadouts, appLabel: string): ReactNode {
  if (readouts.requestsPerMinute === 0) return <>No requests in the last minute. The list below is based on the traffic already stored.</>
  return (
    <>
      In the last minute {appLabel} answered <strong className="figure">{readouts.requestsPerMinute}</strong>{' '}
      {readouts.requestsPerMinute === 1 ? 'request' : 'requests'}
      {readouts.serverErrors > 0 ? (
        <>
          , and <SignalText signal="server">{readouts.serverErrors}</SignalText> failed with a server error (
          {((readouts.errorShare ?? 0) * 100).toFixed(1)}%)
        </>
      ) : (
        <> without a server error</>
      )}
      .{' '}
      {readouts.p50 !== null && readouts.p95 !== null && (
        <>
          Half took under <strong className="figure">{formatMilliseconds(readouts.p50)}</strong>, one in twenty took longer than{' '}
          <strong className="figure">{formatMilliseconds(readouts.p95)}</strong>.
        </>
      )}
    </>
  )
}

export function HealthVerdict({ findings, readouts, appLabel }: HealthVerdictProps): ReactNode {
  return (
    <header className="verdict" data-testid="health-verdict">
      <h1 className="verdict-headline">{headline(findings)}</h1>
      <p className="verdict-lede">{trafficSentence(readouts, appLabel)}</p>
    </header>
  )
}
