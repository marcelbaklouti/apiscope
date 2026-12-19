import WebSocket from 'ws'
import {
  PROTOCOL_VERSION,
  decodeWireMessage,
  encodeWireMessage,
  type AppMetadata,
  type RouteRegistryEntry,
  type SpanBatchPayload
} from '@apiscope/core'
import { captureCpuProfile } from './profiling/capture'
import { buildFlamegraph } from './profiling/flamegraph'
import { cpuProfileToPprof } from './profiling/pprof'

export interface CollectorTransportOptions {
  collectorUrl: string
  app: AppMetadata
  reconnectDelayMs?: number
  ingestToken?: string
  maxQueuedSpans?: number
}

export const DEFAULT_MAX_QUEUED_SPANS = 1000

interface QueuedBatch {
  batch: SpanBatchPayload
  spanCount: number
}

function resolveMaxQueuedSpans(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_MAX_QUEUED_SPANS
  return Math.max(0, Math.floor(requested))
}

function countSpans(batch: SpanBatchPayload): number {
  return batch.spans.length + batch.childSpans.length
}

function resolveIngestToken(explicitToken: string | undefined): string | null {
  const candidate = explicitToken ?? readEnvironmentToken()
  return candidate === undefined || candidate === '' ? null : candidate
}

function readEnvironmentToken(): string | undefined {
  try {
    return process.env['APISCOPE_INGEST_TOKEN']
  } catch {
    return undefined
  }
}

async function handleProfileRequest(requestId: string, durationMs: number): Promise<string> {
  try {
    const profile = await captureCpuProfile(durationMs)
    const flamegraph = buildFlamegraph(profile)
    const pprofBytes = cpuProfileToPprof(profile)
    return encodeWireMessage({
      type: 'profile-result',
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      ok: true,
      flamegraph,
      pprofBase64: Buffer.from(pprofBytes).toString('base64')
    })
  } catch (error) {
    return encodeWireMessage({
      type: 'profile-result',
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

export class CollectorTransport {
  private socket: WebSocket | null = null
  private routes: RouteRegistryEntry[] = []
  private readonly queuedBatches: QueuedBatch[] = []
  private queuedSpans = 0
  private droppedWhileQueued = 0
  private handshakeSent = false
  private stopped = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly reconnectDelayMs: number
  private readonly ingestToken: string | null
  private readonly maxQueuedSpans: number

  constructor(private readonly options: CollectorTransportOptions) {
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1000
    this.ingestToken = resolveIngestToken(options.ingestToken)
    this.maxQueuedSpans = resolveMaxQueuedSpans(options.maxQueuedSpans)
  }

  get isConnected(): boolean {
    return this.isOpen() && this.handshakeSent
  }

  get queuedSpanCount(): number {
    return this.queuedSpans
  }

  start(): void {
    this.stopped = false
    this.connect()
  }

  setRoutes(routes: RouteRegistryEntry[]): void {
    this.routes = routes
    this.sendRaw(encodeWireMessage({ type: 'registry-update', protocolVersion: PROTOCOL_VERSION, routes }))
  }

  sendBatch(batch: SpanBatchPayload): void {
    try {
      if (this.isConnected) {
        this.flushQueuedBatches()
        if (this.queuedBatches.length === 0 && this.deliver(batch)) return
      }
      this.enqueue(batch)
    } catch {
      return
    }
  }

  stop(): Promise<void> {
    this.stopped = true
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    return new Promise((resolve) => {
      const socket = this.socket
      if (socket === null || socket.readyState === WebSocket.CLOSED) {
        resolve()
        return
      }
      socket.once('close', () => resolve())
      socket.close()
    })
  }

  private isOpen(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN
  }

  private sendRaw(payload: string): boolean {
    const socket = this.socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(payload)
      return true
    } catch {
      return false
    }
  }

  private enqueue(batch: SpanBatchPayload): void {
    const spanCount = countSpans(batch)
    if (spanCount === 0) {
      this.droppedWhileQueued += batch.droppedCount
      return
    }
    this.queuedBatches.push({ batch, spanCount })
    this.queuedSpans += spanCount
    this.dropOldestOverBound()
  }

  private dropOldestOverBound(): void {
    while (this.queuedSpans > this.maxQueuedSpans) {
      const oldest = this.queuedBatches.shift()
      if (oldest === undefined) return
      this.queuedSpans -= oldest.spanCount
      this.droppedWhileQueued += oldest.spanCount + oldest.batch.droppedCount
    }
  }

  private deliver(batch: SpanBatchPayload): boolean {
    const delivered = this.sendRaw(
      encodeWireMessage({
        type: 'span-batch',
        protocolVersion: PROTOCOL_VERSION,
        spans: batch.spans,
        childSpans: batch.childSpans,
        droppedCount: batch.droppedCount + this.droppedWhileQueued
      })
    )
    if (delivered) this.droppedWhileQueued = 0
    return delivered
  }

  private flushQueuedBatches(): void {
    for (let next = this.queuedBatches[0]; next !== undefined; next = this.queuedBatches[0]) {
      if (!this.deliver(next.batch)) return
      this.queuedBatches.shift()
      this.queuedSpans -= next.spanCount
    }
  }

  private flushAfterHandshake(): void {
    this.flushQueuedBatches()
    if (this.queuedBatches.length === 0 && this.droppedWhileQueued > 0) this.deliver({ spans: [], childSpans: [], droppedCount: 0 })
  }

  private ingestUrl(): string {
    const base = this.options.collectorUrl.replace(/\/$/, '')
    return base.endsWith('/ws/ingest') ? base : `${base}/ws/ingest`
  }

  private scheduleReconnect(): void {
    if (this.stopped) return
    this.reconnectTimer = setTimeout(() => this.connect(), this.reconnectDelayMs)
    this.reconnectTimer.unref?.()
  }

  private openSocket(): WebSocket | null {
    try {
      return this.ingestToken === null
        ? new WebSocket(this.ingestUrl())
        : new WebSocket(this.ingestUrl(), { headers: { authorization: `Bearer ${this.ingestToken}` } })
    } catch {
      return null
    }
  }

  private connect(): void {
    this.handshakeSent = false
    const socket = this.openSocket()
    this.socket = socket
    if (socket === null) {
      this.scheduleReconnect()
      return
    }
    socket.on('open', () => {
      this.handshakeSent = this.sendRaw(
        encodeWireMessage({
          type: 'handshake',
          protocolVersion: PROTOCOL_VERSION,
          app: this.options.app,
          routes: this.routes
        })
      )
      if (this.handshakeSent) this.flushAfterHandshake()
    })
    socket.on('message', (data) => {
      const decoded = decodeWireMessage(String(data))
      if (!decoded.ok || decoded.message.type !== 'profile-request') return
      const { requestId, durationMs } = decoded.message
      void handleProfileRequest(requestId, durationMs).then((payload) => this.sendRaw(payload))
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.handshakeSent = false
      this.socket = null
      this.scheduleReconnect()
    })
  }
}
