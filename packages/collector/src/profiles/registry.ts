import { randomBytes } from 'node:crypto'
import { PROTOCOL_VERSION, decodeWireMessage, encodeWireMessage, type FlameNode } from '@apiscope/core'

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
    const { requestId, ok, flamegraph, pprofBase64, error } = decoded.message
    const pending = this.pendingRequests.get(requestId)
    if (pending === undefined || pending.socket !== socket) return true
    this.settle(requestId, pending)
    const result: ProfileResult = { ok }
    if (flamegraph !== undefined) result.flamegraph = flamegraph
    if (pprofBase64 !== undefined) result.pprofBase64 = pprofBase64
    if (error !== undefined) result.error = error
    pending.resolve(result)
    return true
  }

  requestProfile(appName: string, durationMs: number): Promise<ProfileResult> {
    const socket = this.connectedApps.get(appName)
    if (socket === undefined) {
      return Promise.reject(new Error(`app "${appName}" is not connected`))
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
