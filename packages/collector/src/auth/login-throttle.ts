import { createHash } from 'node:crypto'
import { isIP, isIPv4 } from 'node:net'
import type { CounterReading, SharedState } from '../live/shared-state'

export interface LoginThrottleOptions {
  sharedState: SharedState
  maxFailures: number
  maxFailuresPerUsernameNetwork: number
  windowMs: number
  now?: () => number
}

export interface LoginAttempt {
  claimUsername(username: string): Promise<number | null>
  succeed(): Promise<void>
  fail(): void
  release(): Promise<void>
}

export type LoginAdmission = { admitted: true; attempt: LoginAttempt } | { admitted: false; retryAfterSeconds: number }

export interface LoginThrottle {
  admit(clientAddress: string | undefined): Promise<LoginAdmission>
}

const unknownClientKey = 'unknown'
const ipv4MappedPrefix = '::ffff:'
const ipv6NetworkHextets = 4
const ipv6SiteHextets = 3
const ipv6TotalHextets = 8

function expandIpv6Hextets(address: string): string[] | null {
  const withoutZone = address.split('%')[0] ?? ''
  const halves = withoutZone.split('::')
  if (halves.length > 2) return null
  const toHextets = (half: string | undefined): string[] => (half === undefined || half === '' ? [] : half.split(':'))
  const headHextets = toHextets(halves[0])
  const tailHextets = toHextets(halves[1]).flatMap((hextet) => {
    if (!isIPv4(hextet)) return [hextet]
    const octets = hextet.split('.').map(Number)
    const [first = 0, second = 0, third = 0, fourth = 0] = octets
    return [((first << 8) | second).toString(16), ((third << 8) | fourth).toString(16)]
  })
  const missingHextets = halves.length === 2 ? ipv6TotalHextets - headHextets.length - tailHextets.length : 0
  const hextets = [...headHextets, ...Array.from({ length: missingHextets }, () => '0'), ...tailHextets]
  if (hextets.length !== ipv6TotalHextets) return null
  return hextets.map((hextet) => Number.parseInt(hextet, 16).toString(16))
}

function normalizedAddress(address: string | undefined): { version: 4 | 6; address: string } | null {
  const withoutZone = address?.split('%')[0] ?? ''
  if (withoutZone.toLowerCase().startsWith(ipv4MappedPrefix)) {
    const embedded = withoutZone.slice(ipv4MappedPrefix.length)
    if (isIPv4(embedded)) return { version: 4, address: embedded }
  }
  const version = isIP(withoutZone)
  return version === 4 || version === 6 ? { version, address: withoutZone } : null
}

function addressPrefix(address: string | undefined, ipv4Octets: number, ipv6Hextets: number): string {
  const normalized = normalizedAddress(address)
  if (normalized === null) return unknownClientKey
  if (normalized.version === 4) {
    if (ipv4Octets === 4) return normalized.address
    return `${normalized.address.split('.').slice(0, ipv4Octets).join('.')}/${ipv4Octets * 8}`
  }
  const hextets = expandIpv6Hextets(normalized.address)
  if (hextets === null) return unknownClientKey
  return `${hextets.slice(0, ipv6Hextets).join(':')}::/${ipv6Hextets * 16}`
}

export function clientKeyForAddress(address: string | undefined): string {
  return addressPrefix(address, 4, ipv6NetworkHextets)
}

export function networkKeyForAddress(address: string | undefined): string {
  return addressPrefix(address, 3, ipv6SiteHextets)
}

function usernameDigest(username: string): string {
  return createHash('sha256').update(username, 'utf8').digest('base64url')
}

function secondsUntil(remainingMs: number): number {
  return Math.max(1, Math.ceil(remainingMs / 1000))
}

export function createLoginThrottle(options: LoginThrottleOptions): LoginThrottle {
  const { sharedState, maxFailures, maxFailuresPerUsernameNetwork, windowMs } = options
  const now = options.now ?? Date.now

  function createAttempt(clientAddress: string | undefined, clientCounter: string, clientReading: CounterReading): LoginAttempt {
    const clientWindowEndsAt = now() + clientReading.remainingMs
    let claimed: { ownFailuresCounter: string; networkCounter: string } | null = null
    let settled = false

    async function forgive(count: number, networkCounter: string | null): Promise<void> {
      if (count <= 0) return
      if (now() < clientWindowEndsAt) await sharedState.decrementCounter(clientCounter, count)
      if (networkCounter !== null) await sharedState.decrementCounter(networkCounter, count)
    }

    async function release(): Promise<void> {
      if (settled) return
      settled = true
      if (claimed === null) return forgive(1, null)
      await forgive(await sharedState.decrementCounter(claimed.ownFailuresCounter, 1), claimed.networkCounter)
    }

    return {
      async claimUsername(username) {
        const digest = usernameDigest(username)
        const ownFailuresCounter = `login:own:${clientKeyForAddress(clientAddress)}:${digest}`
        const networkCounter = `login:network:${networkKeyForAddress(clientAddress)}:${digest}`
        claimed = { ownFailuresCounter, networkCounter }
        const [, networkReading] = await Promise.all([
          sharedState.incrementCounter(ownFailuresCounter, Math.max(1, clientWindowEndsAt - now())),
          sharedState.incrementCounter(networkCounter, windowMs)
        ])
        if (networkReading.count <= maxFailuresPerUsernameNetwork) return null
        await release()
        return secondsUntil(networkReading.remainingMs)
      },
      async succeed() {
        if (settled || claimed === null) return
        settled = true
        await forgive(await sharedState.takeCounter(claimed.ownFailuresCounter), claimed.networkCounter)
      },
      fail() {
        settled = true
      },
      release
    }
  }

  return {
    async admit(clientAddress) {
      const clientCounter = `login:client:${clientKeyForAddress(clientAddress)}`
      const reading = await sharedState.incrementCounter(clientCounter, windowMs)
      const attempt = createAttempt(clientAddress, clientCounter, reading)
      if (reading.count <= maxFailures) return { admitted: true, attempt }
      await attempt.release()
      return { admitted: false, retryAfterSeconds: secondsUntil(reading.remainingMs) }
    }
  }
}
