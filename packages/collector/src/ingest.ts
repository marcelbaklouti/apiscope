import { decodeWireMessage, validateChildSpan, validateRequestSpan, type ChildSpan, type DecodeError, type DecodeResult, type RequestSpan } from '@apiscope/core'
import {
  boundAppName,
  boundChildSpanForIngest,
  boundDecodeError,
  boundLabel,
  boundRoutes,
  boundSpanForIngest,
  clockSkewOf,
  uniqueById,
  withoutInvalidEntries
} from './ingest-bounds'
import { KeptSpanLedger } from './kept-spans'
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

export interface IngestProcessorOptions {
  now?: () => number
}

export class IngestProcessor {
  private readonly keptSpans = new KeptSpanLedger()
  private readonly now: () => number

  constructor(
    private readonly store: SpanStore,
    private readonly hub: LiveTransport,
    private readonly sampler: Sampler,
    private readonly metrics: CollectorMetrics,
    private readonly exporter?: OtlpExporter,
    options: IngestProcessorOptions = {}
  ) {
    this.now = options.now ?? Date.now
  }

  async process(raw: string, session: IngestSession): Promise<IngestResult> {
    return this.processDecoded(decodeWireMessage(raw), session)
  }

  async processDecoded(decoded: DecodeResult, session: IngestSession): Promise<IngestResult> {
    if (!decoded.ok) return { ok: false, error: boundDecodeError(decoded.error) }
    const message = decoded.message
    if (message.type === 'profile-request' || message.type === 'profile-result') {
      return { ok: false, error: { kind: 'unsupported-on-ingest-channel' } }
    }
    if (message.type === 'handshake') {
      const { name, framework, runtime, pid } = message.app
      const authenticatedName = session.authenticatedApp ?? ''
      const app = {
        name: boundAppName(authenticatedName === '' ? name : authenticatedName),
        framework: boundLabel(framework),
        runtime,
        ...(pid === undefined ? {} : { pid })
      }
      const routes = boundRoutes(message.routes)
      session.appName = app.name
      await this.store.replaceRoutes(app.name, routes)
      this.hub.publish({ type: 'app-connected', app })
      this.hub.publish({ type: 'registry', appName: app.name, routes })
      return { ok: true, appName: app.name }
    }
    const authenticatedApp =
      session.authenticatedApp !== undefined && session.authenticatedApp !== null && session.authenticatedApp !== ''
        ? session.authenticatedApp
        : null
    if (authenticatedApp === null && session.appName === null) return { ok: false, error: { kind: 'missing-app' } }
    const appName = boundAppName(authenticatedApp ?? session.appName ?? '')
    if (message.type === 'registry-update') {
      const routes = boundRoutes(message.routes)
      await this.store.replaceRoutes(appName, routes)
      this.hub.publish({ type: 'registry', appName, routes })
      return { ok: true, appName }
    }
    await this.ingestValidSpans(appName, message.spans, message.childSpans, message.droppedCount)
    return { ok: true, appName }
  }

  async ingestSpans(appName: string, spans: RequestSpan[], childSpans: ChildSpan[], upstreamDroppedCount = 0): Promise<void> {
    const validSpans = withoutInvalidEntries(spans, validateRequestSpan)
    const validChildSpans = withoutInvalidEntries(childSpans, validateChildSpan)
    const invalidCount = spans.length - validSpans.length + childSpans.length - validChildSpans.length
    await this.ingestValidSpans(boundAppName(appName), validSpans, validChildSpans, upstreamDroppedCount + invalidCount)
  }

  private async ingestValidSpans(appName: string, spans: RequestSpan[], childSpans: ChildSpan[], upstreamDroppedCount: number): Promise<void> {
    const now = this.now()
    const clockSkew = clockSkewOf(spans, childSpans, now)
    const boundedSpans = uniqueById(spans.map((span) => boundSpanForIngest(span, now, clockSkew)))
    const boundedChildSpans = uniqueById(childSpans.map((childSpan) => boundChildSpanForIngest(childSpan, now, clockSkew)))
    let droppedCount = upstreamDroppedCount
    const keptSpans: RequestSpan[] = []
    for (const span of boundedSpans) {
      if (this.sampler.keep(span, appName)) {
        keptSpans.push(span)
        this.keptSpans.remember(appName, span.id)
      } else {
        droppedCount += 1
      }
    }
    const keptChildSpans: ChildSpan[] = []
    for (const childSpan of boundedChildSpans) {
      if (!this.keptSpans.has(appName, childSpan.parentSpanId)) continue
      if (this.keptSpans.claimChild(appName, childSpan.parentSpanId)) keptChildSpans.push(childSpan)
      else droppedCount += 1
    }
    this.keptSpans.trim(appName)
    const insertStart = process.hrtime.bigint()
    const outcome = await this.store.insertBatch(appName, { spans: keptSpans, childSpans: keptChildSpans })
    const insertSeconds = Number(process.hrtime.bigint() - insertStart) / 1e9
    const refusedSpanIds = new Set(outcome?.refusedSpanIds ?? [])
    for (const spanId of refusedSpanIds) this.keptSpans.forget(appName, spanId)
    const storedSpans = refusedSpanIds.size === 0 ? keptSpans : keptSpans.filter((span) => !refusedSpanIds.has(span.id))
    const storedChildSpans = refusedSpanIds.size === 0 ? keptChildSpans : keptChildSpans.filter((childSpan) => !refusedSpanIds.has(childSpan.parentSpanId))
    droppedCount += keptSpans.length - storedSpans.length + keptChildSpans.length - storedChildSpans.length
    if (this.exporter !== undefined && (storedSpans.length > 0 || storedChildSpans.length > 0)) {
      void this.exporter.export(storedSpans, storedChildSpans)
    }
    this.metrics.observeInsertSeconds(insertSeconds)
    this.metrics.recordIngestedSpans(appName, storedSpans.length)
    this.metrics.recordDroppedSpans(appName, droppedCount)
    for (const span of storedSpans) this.metrics.recordRequest(appName, span.statusCode)
    if (storedSpans.length > 0 || storedChildSpans.length > 0) {
      this.hub.publish({ type: 'spans', appName, spans: storedSpans, childSpans: storedChildSpans })
    }
    if (droppedCount > 0) this.hub.publish({ type: 'dropped', appName, droppedCount })
  }
}
