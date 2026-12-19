import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { DashboardAuthenticator } from './auth/dashboard-auth'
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
}

const DEFAULT_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024
const INGEST_ACCEPTED_REPLY = JSON.stringify({ accepted: true })
const LIVE_SLOW_CONSUMER_BUFFER_BYTES = 8 * 1024 * 1024
const LIVE_SLOW_CONSUMER_CLOSE_CODE = 1013

const statusTexts: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  421: 'Misdirected Request',
  500: 'Internal Server Error'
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

const GOING_AWAY_CLOSE_CODE = 1001
const SOCKET_CLOSE_GRACE_MS = 500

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
    socket.on('message', (data) => {
      if (profileChannel?.handleInboundMessage(String(data), socket) === true) return
      void processor
        .process(String(data), session)
        .then((result) => {
          if (result.ok && session.appName !== null) profileChannel?.registerApp(session.appName, socket)
          if (socket.readyState !== socket.OPEN) return
          if (result.ok) socket.send(INGEST_ACCEPTED_REPLY)
          else socket.send(JSON.stringify({ error: result.error }))
        })
        .catch(() => {
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ error: 'ingest failed' }))
        })
    })
    socket.on('close', () => {
      if (session.appName !== null) {
        hub.publish({ type: 'app-disconnected', appName: session.appName })
        profileChannel?.unregisterApp(session.appName, socket)
      }
    })
  })

  const liveSockets = new Set<WebSocket>()
  let unsubscribeLiveBroadcast: (() => void) | null = null

  function broadcastLiveEvent(event: LiveEvent): void {
    const serialized = JSON.stringify(event)
    for (const liveSocket of liveSockets) {
      if (liveSocket.readyState !== liveSocket.OPEN) continue
      if (liveSocket.bufferedAmount > LIVE_SLOW_CONSUMER_BUFFER_BYTES) {
        liveSocket.close(LIVE_SLOW_CONSUMER_CLOSE_CODE, 'live consumer too slow')
        continue
      }
      liveSocket.send(serialized)
    }
  }

  liveServer.on('connection', (socket: WebSocket) => {
    liveSockets.add(socket)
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
      ingestServer.handleUpgrade(request, socket, head, (client) => ingestServer.emit('connection', client, request))
    } else if (url.pathname === '/ws/live') {
      if (dashboardAuth === undefined) {
        liveServer.handleUpgrade(request, socket, head, (client) => liveServer.emit('connection', client, request))
        return
      }
      void dashboardAuth
        .authenticate(request)
        .then((identity) => {
          if (identity === null) {
            rejectUpgrade(socket, 401)
            return
          }
          liveServer.handleUpgrade(request, socket, head, (client) => liveServer.emit('connection', client, request))
        })
        .catch(() => rejectUpgrade(socket, 500))
    } else {
      socket.destroy()
    }
  }

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      handleUpgrade(request, socket, head)
    } catch {
      rejectUpgrade(socket, 500)
    }
  })

  server.on('close', () => {
    ingestServer.close()
    liveServer.close()
  })

  return {
    closeAllSockets() {
      for (const socket of [...ingestServer.clients, ...liveServer.clients]) {
        socket.close(GOING_AWAY_CLOSE_CODE, 'collector shutting down')
        setTimeout(() => socket.terminate(), SOCKET_CLOSE_GRACE_MS).unref()
      }
    }
  }
}
