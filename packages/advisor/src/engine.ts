import type { AdvisorContext, AnalyzeResult, Finding, FindingCategory, FindingSeverity } from './types'

export interface Rule {
  id: string
  category: FindingCategory
  detect(context: AdvisorContext): Finding[]
}

export const MAX_FINDINGS_PER_RULE = 1000

const SEVERITY_WEIGHT: Record<FindingSeverity, number> = { critical: 3, warning: 2, advisory: 1 }

function scoreOf(finding: Finding, totalSpans: number): number {
  const trafficShare = Math.min(1, Math.max(0.05, finding.sampleSize / Math.max(totalSpans, 1)))
  const fixability = finding.fix.codeSnippet !== undefined ? 1 : 0.6
  return SEVERITY_WEIGHT[finding.severity] * trafficShare * fixability
}

export function rankFindings(findings: Finding[], totalSpans: number): Finding[] {
  return [...findings].sort((left, right) => scoreOf(right, totalSpans) - scoreOf(left, totalSpans))
}

function mostSevere(findings: Finding[], totalSpans: number): Finding[] {
  if (findings.length <= MAX_FINDINGS_PER_RULE) return findings
  return [...findings]
    .sort(
      (left, right) =>
        SEVERITY_WEIGHT[right.severity] - SEVERITY_WEIGHT[left.severity] || scoreOf(right, totalSpans) - scoreOf(left, totalSpans)
    )
    .slice(0, MAX_FINDINGS_PER_RULE)
}

export function runRules(rules: Rule[], input: AdvisorContext): AnalyzeResult {
  const context = { ...input }
  const findings: Finding[] = []
  const rulesRun: string[] = []
  for (const rule of rules) {
    if (context.config.rules[rule.id]?.enabled === false) continue
    rulesRun.push(rule.id)
    try {
      findings.push(...mostSevere(rule.detect(context), context.spans.length))
    } catch {
      continue
    }
  }
  return {
    findings: rankFindings(findings, context.spans.length),
    rulesRun,
    insufficientData: context.spans.length < context.config.minimumOverallSampleSize
  }
}
