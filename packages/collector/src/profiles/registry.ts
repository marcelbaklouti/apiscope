import { randomBytes } from 'node:crypto'
import { ERROR_MESSAGE_MAX_BYTES, PROTOCOL_VERSION, boundText, decodeWireMessage, encodeWireMessage, type FlameNode, type ProfileResultMessage } from '@apiscope/core'

export interface ProfileResult {
  ok: boolean
  flamegraph?: FlameNode
  pprofBase64?: string
  error?: string
}

export interface ProfileChannelSocket {
  send(data: string): void
}

interface PendingRequest {
  appName: string
  socket: ProfileChannelSocket
  resolve(result: ProfileResult): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

const PROFILE_TIMEOUT_MARGIN_MS = 5000
const MAX_PROFILE_DURATION_MS = 60_000
const base64Pattern = /^[A-Za-z0-9+/]*={0,2}$/

export class ProfileBusyError extends Error {
  constructor(appName: string) {
    super(`a profile of app "${appName}" is already in progress; wait for it to finish`)
  }
}

function newProfileRequestId(): string {
  return randomBytes(16).toString('hex')
}

export class ProfileChannelRegistry {
  private readonly connectedApps = new Map<string, ProfileChannelSocket>()
  private readonly pendingRequests = new Map<string, PendingRequest>()

  registerApp(appName: string, socket: ProfileChannelSocket): void {
    this.connectedApps.set(appName, socket)
  }

  unregisterApp(appName: string, socket?: ProfileChannelSocket): void {
    const registeredSocket = this.connectedApps.get(appName)
    if (registeredSocket === undefined) return
    if (socket !== undefined && socket !== registeredSocket) return
    this.connectedApps.delete(appName)
    for (const [requestId, pending] of this.pendingRequests) {
      if (pending.socket !== registeredSocket) continue
      this.settle(requestId, pending)
      pending.reject(new Error(`app "${pending.appName}" disconnected before the profile completed`))
    }
  }

  isConnected(appName: string): boolean {
    return this.connectedApps.has(appName)
  }

  handleInboundMessage(raw: string, socket: ProfileChannelSocket): boolean {
    const decoded = decodeWireMessage(raw)
    if (!decoded.ok || decoded.message.type !== 'profile-result') return false
    this.acceptResult(decoded.message, socket)
    return true
  }

  expectsResult(requestId: unknown, socket: ProfileChannelSocket): boolean {
    return typeof requestId === 'string' && this.pendingRequests.get(requestId)?.socket === socket
  }

  acceptResult(message: ProfileResultMessage, socket: ProfileChannelSocket): void {
    const { requestId, ok, flamegraph, pprofBase64, error } = message
    const pending = this.pendingRequests.get(requestId)
    if (pending === undefined || pending.socket !== socket) return
    this.settle(requestId, pending)
    if (pprofBase64 !== undefined && !base64Pattern.test(pprofBase64)) {
      pending.resolve({ ok: false, error: 'the app returned a profile that is not valid base64' })
      return
    }
    const result: ProfileResult = { ok }
    if (flamegraph !== undefined) result.flamegraph = flamegraph
    if (pprofBase64 !== undefined) result.pprofBase64 = pprofBase64
    if (error !== undefined) result.error = boundText(error, ERROR_MESSAGE_MAX_BYTES)
    pending.resolve(result)
  }

  requestProfile(appName: string, requestedDurationMs: number): Promise<ProfileResult> {
    if (!Number.isFinite(requestedDurationMs) || requestedDurationMs <= 0) {
      return Promise.reject(new Error('durationMs must be a positive number'))
    }
    const durationMs = Math.min(requestedDurationMs, MAX_PROFILE_DURATION_MS)
    const socket = this.connectedApps.get(appName)
    if (socket === undefined) {
      return Promise.reject(new Error(`app "${appName}" is not connected`))
    }
    for (const pending of this.pendingRequests.values()) {
      if (pending.appName === appName) return Promise.reject(new ProfileBusyError(appName))
    }
    const requestId = newProfileRequestId()
    return new Promise<ProfileResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        reject(new Error(`profile request timed out for app "${appName}"`))
      }, durationMs + PROFILE_TIMEOUT_MARGIN_MS)
      const pending: PendingRequest = { appName, socket, resolve, reject, timer }
      this.pendingRequests.set(requestId, pending)
      try {
        socket.send(encodeWireMessage({ type: 'profile-request', protocolVersion: PROTOCOL_VERSION, requestId, durationMs }))
      } catch (error) {
        this.settle(requestId, pending)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private settle(requestId: string, pending: PendingRequest): void {
    this.pendingRequests.delete(requestId)
    clearTimeout(pending.timer)
  }
}
