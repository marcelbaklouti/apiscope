import { describe, expect, it } from 'vitest'
import { clientKeyForAddress, createLoginThrottle } from '../src/auth/login-throttle'

function manualClock(start = 0): { now: () => number; advance: (milliseconds: number) => void } {
  let current = start
  return {
    now: () => current,
    advance: (milliseconds) => {
      current += milliseconds
    }
  }
}

describe('createLoginThrottle', () => {
  it('allows attempts until the failure budget is spent, then reports a retry delay', () => {
    const clock = manualClock()
    const throttle = createLoginThrottle({ maxFailures: 3, windowMs: 60_000, maxTrackedClients: 100, now: clock.now })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(throttle.retryAfterSeconds('client')).toBeNull()
      throttle.recordFailure('client')
      clock.advance(1000)
    }
    expect(throttle.retryAfterSeconds('client')).toBe(57)
    expect(throttle.retryAfterSeconds('other-client')).toBeNull()
  })

  it('slides the window so old failures stop counting', () => {
    const clock = manualClock()
    const throttle = createLoginThrottle({ maxFailures: 2, windowMs: 10_000, maxTrackedClients: 100, now: clock.now })
    throttle.recordFailure('client')
    clock.advance(6000)
    throttle.recordFailure('client')
    expect(throttle.retryAfterSeconds('client')).toBe(4)
    clock.advance(4001)
    expect(throttle.retryAfterSeconds('client')).toBeNull()
    throttle.recordFailure('client')
    expect(throttle.retryAfterSeconds('client')).toBe(6)
  })

  it('forgets a client after a successful login', () => {
    const throttle = createLoginThrottle({ maxFailures: 1, windowMs: 60_000, maxTrackedClients: 100 })
    throttle.recordFailure('client')
    expect(throttle.retryAfterSeconds('client')).not.toBeNull()
    throttle.reset('client')
    expect(throttle.retryAfterSeconds('client')).toBeNull()
  })

  it('never tracks more clients than configured', () => {
    const throttle = createLoginThrottle({ maxFailures: 5, windowMs: 60_000, maxTrackedClients: 50 })
    for (let index = 0; index < 10_000; index += 1) throttle.recordFailure(`client-${index}`)
    expect(throttle.trackedClients()).toBeLessThanOrEqual(50)
  })

  it('drops expired clients before evicting active ones', () => {
    const clock = manualClock()
    const throttle = createLoginThrottle({ maxFailures: 1, windowMs: 1000, maxTrackedClients: 2, now: clock.now })
    throttle.recordFailure('stale')
    clock.advance(500)
    throttle.recordFailure('active')
    clock.advance(600)
    throttle.recordFailure('newcomer')
    expect(throttle.retryAfterSeconds('active')).not.toBeNull()
    expect(throttle.retryAfterSeconds('newcomer')).not.toBeNull()
    expect(throttle.trackedClients()).toBe(2)
  })
})

describe('clientKeyForAddress', () => {
  it('uses IPv4 addresses as-is and unwraps IPv4-mapped IPv6', () => {
    expect(clientKeyForAddress('203.0.113.7')).toBe('203.0.113.7')
    expect(clientKeyForAddress('::ffff:203.0.113.7')).toBe('203.0.113.7')
  })

  it('groups IPv6 clients by their /64 network', () => {
    expect(clientKeyForAddress('2001:db8:1:2:aaaa::1')).toBe(clientKeyForAddress('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'))
    expect(clientKeyForAddress('2001:db8:1:2::1')).not.toBe(clientKeyForAddress('2001:db8:1:3::1'))
    expect(clientKeyForAddress('::1')).toBe(clientKeyForAddress('::2'))
    expect(clientKeyForAddress('fe80::1%eth0')).toBe(clientKeyForAddress('fe80::2'))
  })

  it('falls back to a shared key when the address is unknown', () => {
    expect(clientKeyForAddress(undefined)).toBe('unknown')
    expect(clientKeyForAddress('garbage')).toBe('unknown')
  })
})
