import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import { createTrustedProxyMatcher } from './trusted-proxies'

export type ClientAddressResolver = (request: IncomingMessage) => string | undefined

function forwardedChain(request: IncomingMessage): string[] {
  const header = request.headers['x-forwarded-for']
  if (header === undefined) return []
  return (Array.isArray(header) ? header.join(',') : header).split(',')
}

export function parseForwardedAddress(entry: string): string | null {
  const trimmed = entry.trim()
  if (isIP(trimmed) !== 0) return trimmed
  const withoutPort = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(trimmed)?.[1] ?? /^([^:]+):\d{1,5}$/.exec(trimmed)?.[1]
  return withoutPort !== undefined && isIP(withoutPort) !== 0 ? withoutPort : null
}

export function createClientAddressResolver(trustedProxies: readonly string[] = []): ClientAddressResolver {
  if (trustedProxies.length === 0) return (request) => request.socket.remoteAddress
  const matcher = createTrustedProxyMatcher(trustedProxies)
  return (request) => {
    let address = request.socket.remoteAddress
    const chain = forwardedChain(request)
    while (matcher.contains(address)) {
      const nextHop = chain.pop()
      if (nextHop === undefined) return address
      const forwardedAddress = parseForwardedAddress(nextHop)
      if (forwardedAddress === null) return address
      address = forwardedAddress
    }
    return address
  }
}
