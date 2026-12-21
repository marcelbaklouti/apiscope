import { useEffect, useRef, useState, type ReactNode } from 'react'
import { routeDetailPath } from '../lib/router'
import type { Finding } from '../lib/types'

export interface FindingCardProps {
  finding: Finding
  rank: number
  expanded: boolean
  showApp: boolean
  onToggle(): void
  onDismiss(): void
}

const SEVERITY_LABEL: Record<Finding['severity'], string> = {
  critical: 'Fix now',
  warning: 'Worth fixing',
  advisory: 'Good to know'
}

function copyToClipboard(text: string): Promise<void> {
  if (navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard.writeText(text)
  }
  return new Promise((resolve, reject) => {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = text
      textarea.setAttribute('readonly', '')
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
      resolve()
    } catch (error) {
      reject(error instanceof Error ? error : new Error('copy failed'))
    }
  })
}

function evidenceHref(finding: Finding): string {
  const target = finding.evidence.deepLink.replace(/^#/, '')
  const firstSpanId = finding.evidence.spanIds[0]
  if (target.startsWith('/inspector') || target.startsWith('/requests')) {
    return firstSpanId === undefined ? '#/requests' : `#/requests/${firstSpanId}`
  }
  if (target.startsWith('/routes')) {
    const method = /^([A-Z]+) /.exec(finding.title)?.[1]
    const pattern = finding.scope.routePattern
    return method !== undefined && pattern !== undefined
      ? `#${routeDetailPath(method, pattern, finding.scope.appName)}`
      : '#/routes'
  }
  return `#${target}`
}

export function FindingCard(props: FindingCardProps): ReactNode {
  const { finding, rank, expanded, showApp, onToggle, onDismiss } = props
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    }
  }, [])

  const handleCopy = () => {
    if (finding.fix.codeSnippet === undefined) return
    void copyToClipboard(finding.fix.codeSnippet).then(() => {
      setCopied(true)
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 1400)
    })
  }

  const routeLabel = finding.scope.level === 'route' && finding.scope.routePattern !== undefined ? finding.scope.routePattern : null
  const bodyId = `finding-body-${finding.ruleId}-${rank}`

  return (
    <li className="finding" data-severity={finding.severity} data-expanded={expanded}>
      <div className="finding-rank-column">
        <span className="finding-rank" aria-label={`rank ${rank}`}>
          {rank}
        </span>
        <span className="finding-severity" data-testid="finding-severity" data-severity={finding.severity}>
          {SEVERITY_LABEL[finding.severity]}
        </span>
      </div>
      <div className="finding-main">
        <h3 className="finding-title" data-testid="finding-title">
          {finding.title}
        </h3>
        {routeLabel !== null && !finding.title.includes(routeLabel) && <p className="finding-route path">{routeLabel}</p>}
        {showApp && finding.scope.appName !== undefined && <p className="finding-route">In {finding.scope.appName}</p>}
        <p className="finding-impact" data-testid="finding-impact">
          {finding.impact.humanized}
        </p>
        <p className="finding-why">{finding.whatAndWhy}</p>
        <div className="finding-actions">
          <button type="button" className="key" data-testid="finding-toggle" aria-expanded={expanded} aria-controls={bodyId} onClick={onToggle}>
            {expanded ? 'Hide the fix' : 'Show the fix'}
          </button>
          <a className="text-link" data-testid="finding-evidence" href={evidenceHref(finding)}>
            Open the requests behind this
          </a>
          <button type="button" className="text-button finding-dismiss" data-testid="finding-dismiss" onClick={onDismiss}>
            Not now
          </button>
        </div>
        {expanded && (
          <div className="finding-body" id={bodyId}>
            <p>{finding.fix.explanation}</p>
            {finding.fix.codeSnippet !== undefined && (
              <div className="code-with-action">
                <pre className="glass code" data-testid="finding-snippet">
                  <code>{finding.fix.codeSnippet}</code>
                </pre>
                <button type="button" className="key" data-testid="finding-copy" onClick={handleCopy}>
                  {copied ? <span data-testid="finding-copied">Copied</span> : 'Copy the fix'}
                </button>
              </div>
            )}
            {finding.fix.docsUrl !== undefined && (
              <a className="text-link" href={finding.fix.docsUrl} target="_blank" rel="noreferrer">
                Read the docs for this fix
              </a>
            )}
          </div>
        )}
      </div>
    </li>
  )
}
