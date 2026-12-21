import { describe, expect, it } from 'vitest'
import { clientKeyForAddress, createLoginThrottle, networkKeyForAddress, type LoginAttempt, type LoginThrottle } from '../src/auth/login-throttle'
import { createInProcessSharedState } from '../src/live/shared-state'

const address = '203.0.113.7'

function manualClock(): { now: () => number; advance: (milliseconds: number) => void } {
  let current = 0
  return {
    now: () => current,
    advance: (milliseconds) => {
      current += milliseconds
    }
  }
}

function throttleWith(maxFailures: number, windowMs = 60_000, maxFailuresPerUsernameNetwork = maxFailures * 3) {
  const clock = manualClock()
  const sharedState = createInProcessSharedState({ now: clock.now })
  return { clock, sharedState, throttle: createLoginThrottle({ sharedState, maxFailures, maxFailuresPerUsernameNetwork, windowMs, now: clock.now }) }
}

async function admitted(throttle: LoginThrottle, clientAddress = address): Promise<LoginAttempt> {
  const admission = await throttle.admit(clientAddress)
  if (!admission.admitted) throw new Error('expected the attempt to be admitted')
  return admission.attempt
}

async function failedLogin(throttle: LoginThrottle, username: string, clientAddress = address): Promise<void> {
  const attempt = await admitted(throttle, clientAddress)
  expect(await attempt.claimUsername(username)).toBeNull()
  attempt.fail()
  await attempt.release()
}

async function successfulLogin(throttle: LoginThrottle, username: string): Promise<void> {
  const attempt = await admitted(throttle)
  expect(await attempt.claimUsername(username)).toBeNull()
  await attempt.succeed()
  await attempt.release()
}

describe('createLoginThrottle', () => {
  it('counts attempts when they are admitted, before any of them finishes', async () => {
    const { throttle } = throttleWith(3)
    const admissions = await Promise.all(Array.from({ length: 20 }, () => throttle.admit(address)))
    expect(admissions.filter((admission) => admission.admitted)).toHaveLength(3)
  })

  it('reports a retry delay once the budget is spent and frees the client when the window ends', async () => {
    const { throttle, clock } = throttleWith(2)
    await failedLogin(throttle, 'bob')
    clock.advance(3000)
    await failedLogin(throttle, 'bob')
    expect(await throttle.admit(address)).toEqual({ admitted: false, retryAfterSeconds: 57 })
    expect((await throttle.admit('198.51.100.1')).admitted).toBe(true)
    clock.advance(57_000)
    expect((await throttle.admit(address)).admitted).toBe(true)
  })

  it('does not extend the window or the count for rejected attempts', async () => {
    const { throttle, clock } = throttleWith(1)
    await failedLogin(throttle, 'bob')
    for (let attempt = 0; attempt < 50; attempt += 1) {
      clock.advance(1000)
      expect((await throttle.admit(address)).admitted).toBe(false)
    }
    clock.advance(10_000)
    await failedLogin(throttle, 'bob')
  })

  it('keeps failures against other usernames when one username succeeds', async () => {
    const { throttle } = throttleWith(4)
    for (let guess = 0; guess < 3; guess += 1) {
      await failedLogin(throttle, 'admin')
      await successfulLogin(throttle, 'mallory')
    }
    await failedLogin(throttle, 'admin')
    expect((await throttle.admit(address)).admitted).toBe(false)
  })

  it('does not erase other failures when one user logs in several times at once', async () => {
    const { throttle } = throttleWith(6)
    await failedLogin(throttle, 'admin')
    await failedLogin(throttle, 'admin')
    const attempts = await Promise.all([admitted(throttle), admitted(throttle), admitted(throttle), admitted(throttle)])
    for (const attempt of attempts) await attempt.claimUsername('mallory')
    for (const attempt of attempts) await attempt.succeed()
    for (let guess = 0; guess < 4; guess += 1) await failedLogin(throttle, 'admin')
    expect((await throttle.admit(address)).admitted).toBe(false)
  })

  it('limits one username across a network without locking it out from elsewhere', async () => {
    const { throttle } = throttleWith(2, 60_000, 3)
    await failedLogin(throttle, 'admin', '2001:db8:1:1::1')
    await failedLogin(throttle, 'admin', '2001:db8:1:2::1')
    await failedLogin(throttle, 'admin', '2001:db8:1:3::1')
    const sameNetwork = await admitted(throttle, '2001:db8:1:4::1')
    expect(await sameNetwork.claimUsername('admin')).toBe(60)
    const elsewhere = await admitted(throttle, '2001:db8:2:1::1')
    expect(await elsewhere.claimUsername('admin')).toBeNull()
  })

  it('gives back the slot of an attempt that never verified a password', async () => {
    const { throttle } = throttleWith(1)
    const attempt = await admitted(throttle)
    await attempt.release()
    expect((await throttle.admit(address)).admitted).toBe(true)
  })

  it('does not let an attempt from an old window lower the count of the next one', async () => {
    const { throttle, clock } = throttleWith(2)
    const stale = await admitted(throttle)
    clock.advance(60_001)
    await failedLogin(throttle, 'bob')
    await stale.release()
    await failedLogin(throttle, 'bob')
    expect((await throttle.admit(address)).admitted).toBe(false)
  })

  it('shares one budget between replicas that use the same state', async () => {
    const { sharedState, clock } = throttleWith(1)
    const replicas = Array.from({ length: 5 }, () =>
      createLoginThrottle({ sharedState, maxFailures: 4, maxFailuresPerUsernameNetwork: 12, windowMs: 60_000, now: clock.now })
    )
    const admissions = await Promise.all(replicas.flatMap((replica) => [replica.admit(address), replica.admit(address)]))
    expect(admissions.filter((admission) => admission.admitted)).toHaveLength(4)
  })
})

describe('networkKeyForAddress', () => {
  it('groups IPv4 clients by /24 and IPv6 clients by /48', () => {
    expect(networkKeyForAddress('203.0.113.7')).toBe(networkKeyForAddress('::ffff:203.0.113.200'))
    expect(networkKeyForAddress('203.0.113.7')).not.toBe(networkKeyForAddress('203.0.114.7'))
    expect(networkKeyForAddress('2001:db8:1:2::1')).toBe(networkKeyForAddress('2001:db8:1:ffff::1'))
    expect(networkKeyForAddress('2001:db8:1::1')).not.toBe(networkKeyForAddress('2001:db8:2::1'))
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
