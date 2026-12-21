import type { ReactNode } from 'react'
import { useDashboardStore } from '../lib/store'
import { DEFAULT_SLOW_REQUEST_MS, formatMilliseconds, statusSignal, type Signal } from '../lib/format'

export function useSlowRequestMs(): number {
  return useDashboardStore((state) => state.insights?.slowRequestMs) ?? DEFAULT_SLOW_REQUEST_MS
}

export function SignalText({ signal, children }: { signal: Signal; children: ReactNode }): ReactNode {
  return (
    <span className="signal figure" data-signal={signal}>
      {children}
    </span>
  )
}

export function StatusCode({ code }: { code: number }): ReactNode {
  return <SignalText signal={statusSignal(code)}>{code}</SignalText>
}

export function Duration({ milliseconds }: { milliseconds: number }): ReactNode {
  const slowRequestMs = useSlowRequestMs()
  if (milliseconds >= slowRequestMs) return <SignalText signal="slow">{formatMilliseconds(milliseconds)}</SignalText>
  return <span className="figure">{formatMilliseconds(milliseconds)}</span>
}
