import type { IncomingMessage } from 'node:http'

export interface RequestGuardOptions {
  bindHost: string
  allowedHosts?: string[]
}

export type GuardVerdict = { allowed: true } | { allowed: false; statusCode: number; error: string }

const loopbackHostnames = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const loopbackBindHosts = new Set(['127.0.0.1', 'localhost', '::1'])
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS'])
const originForbiddenPaths = new Set(['/ingest', '/ws/ingest', '/v1/traces'])

export const securityHeaders: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "frame-ancestors 'none'",
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer'
}

export function isLoopbackBindHost(host: string): boolean {
  return loopbackBindHosts.has(host)
}

function singleHeader(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name]
  if (value === undefined) return null
  return Array.isArray(value) ? (value[0] ?? null) : value
}

export function hostnameOf(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase()
  if (trimmed.startsWith('[')) {
    const closingBracket = trimmed.indexOf(']')
    return closingBracket === -1 ? trimmed : trimmed.slice(0, closingBracket + 1)
  }
  const portSeparator = trimmed.lastIndexOf(':')
  return portSeparator === -1 ? trimmed : trimmed.slice(0, portSeparator)
}

function originHost(origin: string): string | null {
  try {
    const parsed = new URL(origin)
    return parsed.host.toLowerCase()
  } catch {
    return null
  }
}

export function createRequestGuard(options: RequestGuardOptions) {
  const allowedHostnames = new Set((options.allowedHosts ?? []).map((host) => hostnameOf(host)))
  const enforceHost = isLoopbackBindHost(options.bindHost) || allowedHostnames.size > 0

  function hostAllowed(request: IncomingMessage): boolean {
    if (!enforceHost) return true
    const hostHeader = singleHeader(request, 'host')
    if (hostHeader === null) return false
    const hostname = hostnameOf(hostHeader)
    if (allowedHostnames.has(hostname)) return true
    return isLoopbackBindHost(options.bindHost) && loopbackHostnames.has(hostname)
  }

  function originAllowed(request: IncomingMessage, pathname: string): boolean {
    const origin = singleHeader(request, 'origin')
    if (origin === null) return true
    if (originForbiddenPaths.has(pathname)) return false
    const hostHeader = singleHeader(request, 'host')
    const presentedOriginHost = originHost(origin)
    return hostHeader !== null && presentedOriginHost !== null && presentedOriginHost === hostHeader.trim().toLowerCase()
  }

  return {
    checkRequest(request: IncomingMessage, pathname: string): GuardVerdict {
      if (!hostAllowed(request)) return { allowed: false, statusCode: 421, error: 'host-not-allowed' }
      const method = (request.method ?? 'GET').toUpperCase()
      if (safeMethods.has(method)) return { allowed: true }
      if (!originAllowed(request, pathname)) return { allowed: false, statusCode: 403, error: 'origin-not-allowed' }
      if (pathname.startsWith('/api/')) {
        const contentType = singleHeader(request, 'content-type') ?? ''
        const mediaType = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
        if (mediaType !== 'application/json') return { allowed: false, statusCode: 415, error: 'content-type must be application/json' }
      }
      return { allowed: true }
    },
    checkUpgrade(request: IncomingMessage, pathname: string): GuardVerdict {
      if (!hostAllowed(request)) return { allowed: false, statusCode: 421, error: 'host-not-allowed' }
      if (!originAllowed(request, pathname)) return { allowed: false, statusCode: 403, error: 'origin-not-allowed' }
      return { allowed: true }
    }
  }
}

export type RequestGuard = ReturnType<typeof createRequestGuard>
