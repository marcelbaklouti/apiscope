import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { decodeWireValue, type DecodeResult } from '@apiscope/core'
import type { DashboardAuthenticator, DashboardSession } from './auth/dashboard-auth'
import { createNoneIngestAuthenticator, type IngestAuthenticator } from './auth/ingest-auth'
import { IngestProcessor, type IngestSession } from './ingest'
import type { LiveTransport } from './live/live-transport'
import type { LiveEvent } from './live-events'
import type { CollectorMetrics } from './metrics'
import type { ProfileChannelRegistry } from './profiles/registry'
import type { RequestGuard } from './request-guard'

export interface WebSocketOptions {
  guard?: RequestGuard
  maxPayloadBytes?: number
  liveReauthenticationIntervalMs?: number
  upgradeAuthenticationTimeoutMs?: number
}

const DEFAULT_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024
const INGEST_ACCEPTED_REPLY = JSON.stringify({ accepted: true })
const LIVE_SLOW_CONSUMER_BUFFER_BYTES = 8 * 1024 * 1024
const LIVE_SLOW_CONSUMER_CLOSE_CODE = 1013
const POLICY_VIOLATION_CLOSE_CODE = 1008
const LIVE_REAUTHENTICATION_INTERVAL_MS = 30_000
const UPGRADE_AUTHENTICATION_TIMEOUT_MS = 10_000
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

const statusTexts: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  421: 'Misdirected Request',
  500: 'Internal Server Error',
  503: 'Service Unavailable'
}

function rejectUpgrade(socket: Duplex, statusCode: number): void {
  if (socket.destroyed) return
  socket.write(`HTTP/1.1 ${statusCode} ${statusTexts[statusCode] ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

function parseUpgradeUrl(rawUrl: string | undefined): URL | null {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost')
  } catch {
    return null
  }
}

function ignoreSocketError(): void {}

function terminateAfterGrace(socket: WebSocket): void {
  setTimeout(() => socket.terminate(), SOCKET_CLOSE_GRACE_MS).unref()
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  socket.close(code, reason)
  terminateAfterGrace(socket)
}

function parseFrame(raw: string): { parsed: true; value: unknown } | { parsed: false } {
  try {
    return { parsed: true, value: JSON.parse(raw) }
  } catch {
    return { parsed: false }
  }
}

function profileResultRequestId(value: unknown): { requestId: unknown } | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, requestId } = value as { type?: unknown; requestId?: unknown }
  return type === 'profile-result' ? { requestId } : null
}

const GOING_AWAY_CLOSE_CODE = 1001
const SOCKET_CLOSE_GRACE_MS = 500

type LiveSession = Pick<DashboardSession, 'expiresAt' | 'sessionId'> | { expiresAt: null; sessionId: null }

const anonymousLiveSession: LiveSession = { expiresAt: null, sessionId: null }

export interface WebSocketShutdown {
  closeAllSockets(): void
}

export function attachWebSockets(
  server: Server,
  processor: IngestProcessor,
  hub: LiveTransport,
  ingestAuth: IngestAuthenticator = createNoneIngestAuthenticator(),
  metrics?: CollectorMetrics,
  profileChannel?: ProfileChannelRegistry,
  dashboardAuth?: DashboardAuthenticator,
  options: WebSocketOptions = {}
): WebSocketShutdown {
  const maxPayload = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES
  const ingestServer = new WebSocketServer({ noServer: true, maxPayload })
  const liveServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })
  let liveSubscriberCount = 0

  ingestServer.on('connection', (socket: WebSocket, request) => {
    const authenticatedApp = (request as { apiscopeAuthenticatedApp?: string | null }).apiscopeAuthenticatedApp ?? null
    const session: IngestSession = { appName: null, authenticatedApp }

    function replyIngestFailed(): void {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ error: 'ingest failed' }))
    }

    function handleFrame(raw: string): void {
      const frame = parseFrame(raw)
      const profileResult = frame.parsed ? profileResultRequestId(frame.value) : null
      if (profileChannel !== undefined && profileResult !== null && !profileChannel.expectsResult(profileResult.requestId, socket)) return
      const decoded: DecodeResult = frame.parsed ? decodeWireValue(frame.value) : { ok: false, error: { kind: 'invalid-json' } }
      if (profileChannel !== undefined && decoded.ok && decoded.message.type === 'profile-result') {
        profileChannel.acceptResult(decoded.message, socket)
        return
      }
      void processor
        .processDecoded(decoded, session)
        .then((result) => {
          if (result.ok && session.appName !== null) profileChannel?.registerApp(session.appName, socket)
          if (socket.readyState !== socket.OPEN) return
          if (result.ok) socket.send(INGEST_ACCEPTED_REPLY)
          else socket.send(JSON.stringify({ error: result.error }))
        })
        .catch(replyIngestFailed)
    }

    socket.on('error', () => terminateAfterGrace(socket))
    socket.on('message', (data) => {
      try {
        handleFrame(String(data))
      } catch {
        replyIngestFailed()
      }
    })
    socket.on('close', () => {
      if (session.appName !== null) {
        hub.publish({ type: 'app-disconnected', appName: session.appName })
        profileChannel?.unregisterApp(session.appName, socket)
      }
    })
  })

  const liveSockets = new Map<WebSocket, string | null>()
  let unsubscribeLiveBroadcast: (() => void) | null = null

  function broadcastLiveEvent(event: LiveEvent): void {
    const serialized = JSON.stringify(event)
    for (const liveSocket of liveSockets.keys()) {
      if (liveSocket.readyState !== liveSocket.OPEN) continue
      if (liveSocket.bufferedAmount > LIVE_SLOW_CONSUMER_BUFFER_BYTES) {
        liveSocket.close(LIVE_SLOW_CONSUMER_CLOSE_CODE, 'live consumer too slow')
        continue
      }
      liveSocket.send(serialized)
    }
  }

  const stopListeningForRevocations = dashboardAuth?.onSessionRevoked?.((sessionId) => {
    for (const [liveSocket, liveSessionId] of liveSockets) {
      if (liveSessionId === sessionId) closeSocket(liveSocket, POLICY_VIOLATION_CLOSE_CODE, 'session ended')
    }
  })

  async function resolveLiveSession(authenticator: DashboardAuthenticator, request: IncomingMessage): Promise<LiveSession | null> {
    if (authenticator.resolveSession !== undefined) return authenticator.resolveSession(request)
    return (await authenticator.authenticate(request)) === null ? null : anonymousLiveSession
  }

  function superviseLiveSocket(socket: WebSocket, request: IncomingMessage, expiresAt: number | null): void {
    if (dashboardAuth === undefined || dashboardAuth.mode === 'none') return
    const authenticator = dashboardAuth
    const endSession = (): void => closeSocket(socket, POLICY_VIOLATION_CLOSE_CODE, 'session ended')
    const reauthenticationTimer = setInterval(() => {
      resolveLiveSession(authenticator, request)
        .then((session) => {
          if (session === null) endSession()
        })
        .catch(endSession)
    }, options.liveReauthenticationIntervalMs ?? LIVE_REAUTHENTICATION_INTERVAL_MS)
    reauthenticationTimer.unref()
    const expiryTimer =
      expiresAt === null ? undefined : setTimeout(endSession, Math.min(Math.max(0, expiresAt - Date.now()), MAX_TIMER_DELAY_MS)).unref()
    socket.on('close', () => {
      clearInterval(reauthenticationTimer)
      clearTimeout(expiryTimer)
    })
  }

  liveServer.on('connection', (socket: WebSocket, request: IncomingMessage, session: LiveSession = anonymousLiveSession) => {
    socket.on('error', () => terminateAfterGrace(socket))
    liveSockets.set(socket, session.sessionId)
    superviseLiveSocket(socket, request, session.expiresAt)
    if (unsubscribeLiveBroadcast === null) unsubscribeLiveBroadcast = hub.subscribe(broadcastLiveEvent)
    liveSubscriberCount += 1
    metrics?.setLiveSubscribers(liveSubscriberCount)
    socket.on('close', () => {
      liveSockets.delete(socket)
      if (liveSockets.size === 0 && unsubscribeLiveBroadcast !== null) {
        unsubscribeLiveBroadcast()
        unsubscribeLiveBroadcast = null
      }
      liveSubscriberCount -= 1
      metrics?.setLiveSubscribers(liveSubscriberCount)
    })
  })

  function acceptUpgrade(webSocketServer: WebSocketServer, request: IncomingMessage, socket: Duplex, head: Buffer, session?: LiveSession): void {
    if (socket.destroyed) return
    socket.off('error', ignoreSocketError)
    webSocketServer.handleUpgrade(request, socket, head, (client) => webSocketServer.emit('connection', client, request, session))
  }

  function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = parseUpgradeUrl(request.url)
    if (url === null) {
      rejectUpgrade(socket, 400)
      return
    }
    const verdict = options.guard?.checkUpgrade(request, url.pathname) ?? { allowed: true }
    if (!verdict.allowed) {
      rejectUpgrade(socket, verdict.statusCode)
      return
    }
    if (url.pathname === '/ws/ingest') {
      const identity = ingestAuth.authenticate(request)
      if (identity === null) {
        rejectUpgrade(socket, 401)
        return
      }
      ;(request as { apiscopeAuthenticatedApp?: string | null }).apiscopeAuthenticatedApp = identity.appName === '' ? null : identity.appName
      acceptUpgrade(ingestServer, request, socket, head)
    } else if (url.pathname === '/ws/live') {
      if (dashboardAuth === undefined) {
        acceptUpgrade(liveServer, request, socket, head)
        return
      }
      const authenticationTimer = setTimeout(
        () => rejectUpgrade(socket, 503),
        options.upgradeAuthenticationTimeoutMs ?? UPGRADE_AUTHENTICATION_TIMEOUT_MS
      )
      authenticationTimer.unref()
      void resolveLiveSession(dashboardAuth, request)
        .then((session) => {
          if (session === null) rejectUpgrade(socket, 401)
          else acceptUpgrade(liveServer, request, socket, head, session)
        })
        .catch(() => rejectUpgrade(socket, 500))
        .finally(() => clearTimeout(authenticationTimer))
    } else {
      socket.destroy()
    }
  }

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', ignoreSocketError)
    try {
      handleUpgrade(request, socket, head)
    } catch {
      rejectUpgrade(socket, 500)
    }
  })

  server.on('close', () => {
    stopListeningForRevocations?.()
    ingestServer.close()
    liveServer.close()
  })

  return {
    closeAllSockets() {
      for (const socket of [...ingestServer.clients, ...liveServer.clients]) {
        closeSocket(socket, GOING_AWAY_CLOSE_CODE, 'collector shutting down')
      }
    }
  }
}
