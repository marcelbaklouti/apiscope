import { decodeWireMessage, RecentIdSet, type ChildSpan, type DecodeError, type RequestSpan } from '@apiscope/core'
import type { LiveTransport } from './live/live-transport'
import type { CollectorMetrics } from './metrics'
import type { OtlpExporter } from './otlp/exporter'
import type { Sampler } from './sampling/sampler'
import type { SpanStore } from './store-interface'

export interface IngestSession {
  appName: string | null
  authenticatedApp?: string | null
}

export type IngestResult =
  | { ok: true; appName: string }
  | { ok: false; error: DecodeError | { kind: 'missing-app' } | { kind: 'unsupported-on-ingest-channel' } }

const RECENTLY_KEPT_SPAN_MEMORY = 20_000

export class IngestProcessor {
  private readonly recentlyKeptSpanIds = new RecentIdSet(RECENTLY_KEPT_SPAN_MEMORY)

  constructor(
    private readonly store: SpanStore,
    private readonly hub: LiveTransport,
    private readonly sampler: Sampler,
    private readonly metrics: CollectorMetrics,
    private readonly exporter?: OtlpExporter
  ) {}

  async process(raw: string, session: IngestSession): Promise<IngestResult> {
    const decoded = decodeWireMessage(raw)
    if (!decoded.ok) return { ok: false, error: decoded.error }
    const message = decoded.message
    if (message.type === 'profile-request' || message.type === 'profile-result') {
      return { ok: false, error: { kind: 'unsupported-on-ingest-channel' } }
    }
    if (message.type === 'handshake') {
      const app =
        session.authenticatedApp !== undefined && session.authenticatedApp !== null && session.authenticatedApp !== ''
          ? { ...message.app, name: session.authenticatedApp }
          : message.app
      session.appName = app.name
      await this.store.replaceRoutes(app.name, message.routes)
      this.hub.publish({ type: 'app-connected', app })
      this.hub.publish({ type: 'registry', appName: app.name, routes: message.routes })
      return { ok: true, appName: app.name }
    }
    const authenticatedApp =
      session.authenticatedApp !== undefined && session.authenticatedApp !== null && session.authenticatedApp !== ''
        ? session.authenticatedApp
        : null
    if (authenticatedApp === null && session.appName === null) return { ok: false, error: { kind: 'missing-app' } }
    const appName = authenticatedApp ?? session.appName ?? ''
    if (message.type === 'registry-update') {
      await this.store.replaceRoutes(appName, message.routes)
      this.hub.publish({ type: 'registry', appName, routes: message.routes })
      return { ok: true, appName }
    }
    await this.ingestSpans(appName, message.spans, message.childSpans, message.droppedCount)
    return { ok: true, appName }
  }

  async ingestSpans(appName: string, spans: RequestSpan[], childSpans: ChildSpan[], upstreamDroppedCount = 0): Promise<void> {
    const keptSpans: RequestSpan[] = []
    const keptIds = new Set<string>()
    let droppedBySampler = 0
    for (const span of spans) {
      if (this.sampler.keep(span)) {
        keptSpans.push(span)
        keptIds.add(span.id)
        this.recentlyKeptSpanIds.add(span.id)
      } else {
        droppedBySampler += 1
      }
    }
    const keptChildSpans: ChildSpan[] = childSpans.filter(
      (child) => keptIds.has(child.parentSpanId) || this.recentlyKeptSpanIds.has(child.parentSpanId)
    )
    const insertStart = process.hrtime.bigint()
    await this.store.insertBatch(appName, { spans: keptSpans, childSpans: keptChildSpans })
    const insertSeconds = Number(process.hrtime.bigint() - insertStart) / 1e9
    if (this.exporter !== undefined && (keptSpans.length > 0 || keptChildSpans.length > 0)) {
      void this.exporter.export(keptSpans, keptChildSpans)
    }
    this.metrics.observeInsertSeconds(insertSeconds)
    this.metrics.recordIngestedSpans(appName, keptSpans.length)
    const totalDropped = upstreamDroppedCount + droppedBySampler
    this.metrics.recordDroppedSpans(appName, totalDropped)
    for (const span of keptSpans) this.metrics.recordRequest(appName, span.statusCode)
    if (keptSpans.length > 0 || keptChildSpans.length > 0) {
      this.hub.publish({ type: 'spans', appName, spans: keptSpans, childSpans: keptChildSpans })
    }
    if (totalDropped > 0) this.hub.publish({ type: 'dropped', appName, droppedCount: totalDropped })
  }
}
