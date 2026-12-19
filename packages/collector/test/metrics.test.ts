import { describe, expect, it } from 'vitest'
import { createMetrics, DEFAULT_MAX_APP_LABELS, OVERFLOW_APP_LABEL } from '../src/metrics'

function appLabelsIn(rendered: string, metricName: string): Set<string> {
  const labels = new Set<string>()
  for (const line of rendered.split('\n')) {
    if (!line.startsWith(`${metricName}{`)) continue
    const match = /app="([^"]*)"/.exec(line)
    if (match?.[1] !== undefined) labels.add(match[1])
  }
  return labels
}

describe('collector metrics app label cardinality', () => {
  it('caps distinct app label values at 100 by default', () => {
    expect(DEFAULT_MAX_APP_LABELS).toBe(100)
    expect(OVERFLOW_APP_LABEL).toBe('other')
  })

  it('reports apps beyond the cap as other on every app-labelled metric', async () => {
    const metrics = createMetrics({ maxAppLabels: 3 })
    for (let index = 0; index < 10; index += 1) {
      metrics.recordIngestedSpans(`app-${index}`, 1)
      metrics.recordDroppedSpans(`app-${index}`, 1)
      metrics.recordRequest(`app-${index}`, 200)
    }
    const rendered = await metrics.render()
    for (const metricName of ['apiscope_ingested_spans_total', 'apiscope_dropped_spans_total', 'apiscope_requests_total']) {
      expect(appLabelsIn(rendered, metricName)).toEqual(new Set(['app-0', 'app-1', 'app-2', 'other']))
    }
    expect(rendered).toContain('apiscope_ingested_spans_total{app="other"} 7')
  })

  it('keeps counting apps that were admitted before the cap was reached', async () => {
    const metrics = createMetrics({ maxAppLabels: 2 })
    metrics.recordIngestedSpans('first', 1)
    metrics.recordIngestedSpans('second', 1)
    metrics.recordIngestedSpans('third', 4)
    metrics.recordIngestedSpans('first', 2)
    const rendered = await metrics.render()
    expect(rendered).toContain('apiscope_ingested_spans_total{app="first"} 3')
    expect(rendered).toContain('apiscope_ingested_spans_total{app="other"} 4')
  })

  it('applies the cap with the default limit', async () => {
    const metrics = createMetrics()
    for (let index = 0; index < 250; index += 1) metrics.recordIngestedSpans(`app-${index}`, 1)
    const labels = appLabelsIn(await metrics.render(), 'apiscope_ingested_spans_total')
    expect(labels.size).toBe(DEFAULT_MAX_APP_LABELS + 1)
    expect(labels.has('other')).toBe(true)
  })

  it('reports oversized app names as other without admitting them', async () => {
    const metrics = createMetrics({ maxAppLabels: 2 })
    metrics.recordIngestedSpans('x'.repeat(10_000), 1)
    metrics.recordIngestedSpans('real-app', 1)
    const rendered = await metrics.render()
    expect(rendered).not.toContain('x'.repeat(200))
    expect(appLabelsIn(rendered, 'apiscope_ingested_spans_total')).toEqual(new Set(['other', 'real-app']))
  })

  it('does not admit apps whose counters would not change', async () => {
    const metrics = createMetrics({ maxAppLabels: 1 })
    metrics.recordIngestedSpans('idle-app', 0)
    metrics.recordIngestedSpans('busy-app', 2)
    expect(appLabelsIn(await metrics.render(), 'apiscope_ingested_spans_total')).toEqual(new Set(['busy-app']))
  })
})
