import { BlockList, isIP, isIPv4 } from 'node:net'

export interface TrustedProxyMatcher {
  contains(peerAddress: string | undefined): boolean
}

type AddressFamily = 'ipv4' | 'ipv6'

interface ParsedTrustedProxyEntry {
  address: string
  family: AddressFamily
  prefixLength: number | null
}

const ipv4MappedPrefix = '::ffff:'
const decimalDigitsPattern = /^\d{1,3}$/

export class InvalidTrustedProxiesError extends Error {
  override name = 'InvalidTrustedProxiesError'
}

function unwrapIpv4Mapped(address: string): string {
  const lowercased = address.toLowerCase()
  if (lowercased.startsWith(ipv4MappedPrefix)) {
    const embedded = address.slice(ipv4MappedPrefix.length)
    if (isIPv4(embedded)) return embedded
  }
  return address
}

function familyOf(address: string): AddressFamily | null {
  const version = isIP(address)
  if (version === 4) return 'ipv4'
  if (version === 6) return 'ipv6'
  return null
}

function parseTrustedProxyEntry(entry: string): ParsedTrustedProxyEntry | null {
  const trimmed = entry.trim()
  const segments = trimmed.split('/')
  if (segments.length > 2) return null
  const [rawAddress, rawPrefixLength] = segments
  if (rawAddress === undefined) return null
  const address = rawPrefixLength === undefined ? unwrapIpv4Mapped(rawAddress) : rawAddress
  const family = familyOf(address)
  if (family === null) return null
  if (rawPrefixLength === undefined) return { address, family, prefixLength: null }
  if (!decimalDigitsPattern.test(rawPrefixLength)) return null
  const prefixLength = Number(rawPrefixLength)
  const maximumPrefixLength = family === 'ipv4' ? 32 : 128
  if (prefixLength > maximumPrefixLength) return null
  return { address, family, prefixLength }
}

export function isValidTrustedProxyEntry(entry: string): boolean {
  return parseTrustedProxyEntry(entry) !== null
}

export function createTrustedProxyMatcher(entries: readonly string[]): TrustedProxyMatcher {
  if (entries.length === 0) {
    throw new InvalidTrustedProxiesError(
      'apiscope: proxy dashboard auth requires trustedProxies, the IP addresses or CIDR ranges of the reverse proxies allowed to set the identity header'
    )
  }
  const trustedRanges = new BlockList()
  for (const [index, entry] of entries.entries()) {
    const parsed = parseTrustedProxyEntry(entry)
    if (parsed === null) {
      throw new InvalidTrustedProxiesError(
        `apiscope: trustedProxies[${index}] (${JSON.stringify(entry)}) is not an IP address or CIDR range such as 10.0.0.0/8 or fd00::/8`
      )
    }
    if (parsed.prefixLength === null) trustedRanges.addAddress(parsed.address, parsed.family)
    else trustedRanges.addSubnet(parsed.address, parsed.prefixLength, parsed.family)
  }
  return {
    contains(peerAddress) {
      if (peerAddress === undefined) return false
      const normalizedPeer = unwrapIpv4Mapped(peerAddress)
      const family = familyOf(normalizedPeer)
      if (family === null) return false
      return trustedRanges.check(normalizedPeer, family)
    }
  }
}
