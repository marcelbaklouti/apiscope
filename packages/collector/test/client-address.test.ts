import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { createClientAddressResolver } from '../src/auth/client-address'

function requestFrom(remoteAddress: string, forwardedFor?: string): IncomingMessage {
  return { socket: { remoteAddress }, headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor } } as unknown as IncomingMessage
}

describe('createClientAddressResolver', () => {
  const resolve = createClientAddressResolver(['10.0.0.0/8', 'fd00::/8'])

  it('returns the rightmost untrusted entry when the peer is trusted', () => {
    expect(resolve(requestFrom('10.0.0.1', '1.1.1.1, 203.0.113.9, 10.2.3.4'))).toBe('203.0.113.9')
    expect(resolve(requestFrom('::ffff:10.0.0.1', '203.0.113.9'))).toBe('203.0.113.9')
    expect(resolve(requestFrom('fd00::1', '2001:db8::7'))).toBe('2001:db8::7')
  })

  it('ignores the header from a peer that is not trusted', () => {
    expect(resolve(requestFrom('198.51.100.1', '203.0.113.9'))).toBe('198.51.100.1')
    expect(createClientAddressResolver()(requestFrom('10.0.0.1', '203.0.113.9'))).toBe('10.0.0.1')
  })

  it('accepts entries with a port and stops at garbage', () => {
    expect(resolve(requestFrom('10.0.0.1', '203.0.113.9:4711'))).toBe('203.0.113.9')
    expect(resolve(requestFrom('10.0.0.1', '[2001:db8::7]:4711'))).toBe('2001:db8::7')
    expect(resolve(requestFrom('10.0.0.1', '203.0.113.9, unknown, 10.0.0.2'))).toBe('10.0.0.2')
  })

  it('falls back to the last trusted hop without a client entry', () => {
    expect(resolve(requestFrom('10.0.0.1'))).toBe('10.0.0.1')
    expect(resolve(requestFrom('10.0.0.1', '10.0.0.9'))).toBe('10.0.0.9')
  })
})
