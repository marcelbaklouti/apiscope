import { isIP, isIPv4 } from 'node:net'

export interface LoginThrottleOptions {
  maxFailures: number
  windowMs: number
  maxTrackedClients: number
  now?: () => number
}

export interface LoginThrottle {
  retryAfterSeconds(clientKey: string): number | null
  recordFailure(clientKey: string): void
  reset(clientKey: string): void
  trackedClients(): number
}

const unknownClientKey = 'unknown'
const ipv4MappedPrefix = '::ffff:'
const ipv6NetworkHextets = 4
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

export function clientKeyForAddress(address: string | undefined): string {
  if (address === undefined) return unknownClientKey
  const withoutZone = address.split('%')[0] ?? ''
  if (withoutZone.toLowerCase().startsWith(ipv4MappedPrefix)) {
    const embedded = withoutZone.slice(ipv4MappedPrefix.length)
    if (isIPv4(embedded)) return embedded
  }
  const version = isIP(withoutZone)
  if (version === 4) return withoutZone
  if (version !== 6) return unknownClientKey
  const hextets = expandIpv6Hextets(withoutZone)
  if (hextets === null) return unknownClientKey
  return `${hextets.slice(0, ipv6NetworkHextets).join(':')}::/64`
}

export function createLoginThrottle(options: LoginThrottleOptions): LoginThrottle {
  const now = options.now ?? Date.now
  const failuresByClient = new Map<string, number[]>()

  function failuresWithinWindow(clientKey: string, currentTime: number): number[] {
    const failures = failuresByClient.get(clientKey)
    if (failures === undefined) return []
    const recentFailures = failures.filter((failedAt) => currentTime - failedAt <= options.windowMs)
    if (recentFailures.length === 0) failuresByClient.delete(clientKey)
    else if (recentFailures.length !== failures.length) failuresByClient.set(clientKey, recentFailures)
    return recentFailures
  }

  function dropExpiredClients(currentTime: number): void {
    for (const clientKey of [...failuresByClient.keys()]) failuresWithinWindow(clientKey, currentTime)
  }

  function makeRoomForNewClient(currentTime: number): void {
    if (failuresByClient.size < options.maxTrackedClients) return
    dropExpiredClients(currentTime)
    while (failuresByClient.size >= options.maxTrackedClients) {
      const leastRecentlyFailedClient = failuresByClient.keys().next().value
      if (leastRecentlyFailedClient === undefined) return
      failuresByClient.delete(leastRecentlyFailedClient)
    }
  }

  return {
    retryAfterSeconds(clientKey) {
      const currentTime = now()
      const recentFailures = failuresWithinWindow(clientKey, currentTime)
      if (recentFailures.length < options.maxFailures) return null
      const oldestCountedFailure = recentFailures[recentFailures.length - options.maxFailures] ?? currentTime
      return Math.max(1, Math.ceil((oldestCountedFailure + options.windowMs - currentTime) / 1000))
    },
    recordFailure(clientKey) {
      const currentTime = now()
      const recentFailures = failuresWithinWindow(clientKey, currentTime)
      if (!failuresByClient.has(clientKey)) makeRoomForNewClient(currentTime)
      failuresByClient.delete(clientKey)
      failuresByClient.set(clientKey, [...recentFailures, currentTime].slice(-options.maxFailures))
    },
    reset(clientKey) {
      failuresByClient.delete(clientKey)
    },
    trackedClients() {
      return failuresByClient.size
    }
  }
}
