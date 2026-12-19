import {
  PROTOCOL_VERSION,
  encodeWireMessage,
  toCollectorScheme,
  type AppMetadata,
  type RouteRegistryEntry,
  type SpanBatchPayload
} from '@apiscope/core'

export interface HttpCollectorTransportOptions {
  collectorUrl: string
  app: AppMetadata
  ingestToken?: string
}

function readEnvironmentToken(): string | undefined {
  try {
    const runtimeGlobals = globalThis as { process?: { env?: Record<string, string | undefined> } }
    return runtimeGlobals.process?.env?.['APISCOPE_INGEST_TOKEN']
  } catch {
    return undefined
  }
}

function resolveIngestToken(explicitToken: string | undefined): string | null {
  const candidate = explicitToken ?? readEnvironmentToken()
  return candidate === undefined || candidate === '' ? null : candidate
}

export class HttpCollectorTransport {
  private handshakeDone = false
  private pendingDropped = 0
  private ingestUrl: string
  private readonly authorizationHeaders: Record<string, string>

  constructor(private readonly options: HttpCollectorTransportOptions) {
    this.ingestUrl = `${toCollectorScheme(options.collectorUrl, 'http').replace(/\/$/, '')}/ingest`
    const ingestToken = resolveIngestToken(options.ingestToken)
    this.authorizationHeaders = ingestToken === null ? {} : { authorization: `Bearer ${ingestToken}` }
  }

  async ensureHandshake(routes: RouteRegistryEntry[]): Promise<void> {
    if (this.handshakeDone) return
    try {
      const response = await fetch(this.ingestUrl, {
        method: 'POST',
        headers: { ...this.authorizationHeaders },
        body: encodeWireMessage({
          type: 'handshake',
          protocolVersion: PROTOCOL_VERSION,
          app: this.options.app,
          routes
        })
      })
      if (response.status === 202) this.handshakeDone = true
    } catch {}
  }

  async sendBatch(batch: SpanBatchPayload): Promise<void> {
    const droppedCount = batch.droppedCount + this.pendingDropped
    try {
      const response = await fetch(this.ingestUrl, {
        method: 'POST',
        headers: { ...this.authorizationHeaders, 'x-apiscope-app': this.options.app.name },
        body: encodeWireMessage({
          type: 'span-batch',
          protocolVersion: PROTOCOL_VERSION,
          spans: batch.spans,
          childSpans: batch.childSpans,
          droppedCount
        })
      })
      if (response.status === 202) this.pendingDropped = 0
      else this.pendingDropped = droppedCount + batch.spans.length + batch.childSpans.length
    } catch {
      this.pendingDropped = droppedCount + batch.spans.length + batch.childSpans.length
    }
  }
}
