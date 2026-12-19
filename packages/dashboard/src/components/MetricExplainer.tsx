import { useId, type ReactNode } from 'react'

export interface MetricExplainerProps {
  label: string
  explanation: string
  children: ReactNode
}

export function MetricExplainer(props: MetricExplainerProps): ReactNode {
  const { label, explanation, children } = props
  const tipId = useId()
  return (
    <span className="term">
      <button type="button" className="term-button" data-testid="metric-explainer" aria-label={`${label}: ${explanation}`} aria-describedby={tipId}>
        {children}
      </button>
      <span className="term-tip" id={tipId} role="tooltip">
        {explanation}
      </span>
    </span>
  )
}
