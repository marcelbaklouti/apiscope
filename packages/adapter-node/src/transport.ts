import WebSocket from 'ws'
import {
  PROTOCOL_VERSION,
  allowsInsecureTransport,
  decodeWireMessage,
  encodeWireMessage,
  insecureTransportMessage,
  isInsecureRemoteUrl,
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
  allowInsecureTransport?: boolean
}

const MAX_PROFILE_DURATION_MS = 60_000
let profileInProgress = false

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
  if (profileInProgress) {
    return encodeWireMessage({
      type: 'profile-result',
      protocolVersion: PROTOCOL_VERSION,
      requestId,
      ok: false,
      error: 'a profile is already being captured'
    })
  }
  profileInProgress = true
  try {
    const profile = await captureCpuProfile(Math.min(durationMs, MAX_PROFILE_DURATION_MS))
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
  } finally {
    profileInProgress = false
  }
}

export class CollectorTransport {
  private socket: WebSocket | null = null
  private routes: RouteRegistryEntry[] = []
  private discardedWhileDisconnected = 0
  private stopped = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly reconnectDelayMs: number
  private readonly ingestToken: string | null
  private readonly refusesInsecureTransport: boolean

  constructor(private readonly options: CollectorTransportOptions) {
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1000
    this.ingestToken = resolveIngestToken(options.ingestToken)
    this.refusesInsecureTransport =
      this.ingestToken !== null && isInsecureRemoteUrl(options.collectorUrl) && !allowsInsecureTransport(options.allowInsecureTransport)
  }

  start(): void {
    if (this.refusesInsecureTransport) {
      console.warn(insecureTransportMessage(this.options.collectorUrl))
      return
    }
    this.stopped = false
    this.connect()
  }

  setRoutes(routes: RouteRegistryEntry[]): void {
    this.routes = routes
    this.sendRaw(encodeWireMessage({ type: 'registry-update', protocolVersion: PROTOCOL_VERSION, routes }))
  }

  sendBatch(batch: SpanBatchPayload): void {
    if (!this.isOpen()) {
      this.discardedWhileDisconnected += batch.spans.length + batch.childSpans.length + batch.droppedCount
      return
    }
    const droppedCount = batch.droppedCount + this.discardedWhileDisconnected
    this.discardedWhileDisconnected = 0
    this.sendRaw(
      encodeWireMessage({
        type: 'span-batch',
        protocolVersion: PROTOCOL_VERSION,
        spans: batch.spans,
        childSpans: batch.childSpans,
        droppedCount
      })
    )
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

  private sendRaw(payload: string): void {
    if (this.isOpen()) this.socket?.send(payload)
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
    const socket = this.openSocket()
    this.socket = socket
    if (socket === null) {
      this.scheduleReconnect()
      return
    }
    socket.on('open', () => {
      this.sendRaw(
        encodeWireMessage({
          type: 'handshake',
          protocolVersion: PROTOCOL_VERSION,
          app: this.options.app,
          routes: this.routes
        })
      )
    })
    socket.on('message', (data) => {
      try {
        const decoded = decodeWireMessage(String(data))
        if (!decoded.ok || decoded.message.type !== 'profile-request') return
        const { requestId, durationMs } = decoded.message
        void handleProfileRequest(requestId, durationMs)
          .then((payload) => this.sendRaw(payload))
          .catch(() => {})
      } catch {}
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.socket = null
      this.scheduleReconnect()
    })
  }
}
