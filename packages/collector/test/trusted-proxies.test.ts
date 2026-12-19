import { describe, expect, it } from 'vitest'
import { createTrustedProxyMatcher, isValidTrustedProxyEntry } from '../src/auth/trusted-proxies'

describe('createTrustedProxyMatcher', () => {
  it('matches single IPv4 addresses exactly', () => {
    const matcher = createTrustedProxyMatcher(['10.0.0.1'])
    expect(matcher.contains('10.0.0.1')).toBe(true)
    expect(matcher.contains('10.0.0.2')).toBe(false)
  })

  it('matches IPv4 CIDR ranges', () => {
    const matcher = createTrustedProxyMatcher(['10.0.0.0/8', '192.168.1.0/24'])
    expect(matcher.contains('10.255.3.4')).toBe(true)
    expect(matcher.contains('192.168.1.200')).toBe(true)
    expect(matcher.contains('192.168.2.1')).toBe(false)
    expect(matcher.contains('11.0.0.1')).toBe(false)
  })

  it('matches IPv4-mapped IPv6 peers against IPv4 entries', () => {
    const matcher = createTrustedProxyMatcher(['10.0.0.0/24'])
    expect(matcher.contains('::ffff:10.0.0.1')).toBe(true)
    expect(matcher.contains('::FFFF:10.0.0.1')).toBe(true)
    expect(matcher.contains('::ffff:10.0.1.1')).toBe(false)
  })

  it('matches IPv4 peers against IPv4-mapped IPv6 entries', () => {
    const matcher = createTrustedProxyMatcher(['::ffff:172.16.0.5'])
    expect(matcher.contains('172.16.0.5')).toBe(true)
    expect(matcher.contains('::ffff:172.16.0.5')).toBe(true)
  })

  it('matches IPv6 addresses and CIDR ranges', () => {
    const matcher = createTrustedProxyMatcher(['fd00::/8', '2001:db8::1'])
    expect(matcher.contains('fd12:3456::1')).toBe(true)
    expect(matcher.contains('2001:db8::1')).toBe(true)
    expect(matcher.contains('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe(true)
    expect(matcher.contains('2001:db8::2')).toBe(false)
    expect(matcher.contains('fe80::1')).toBe(false)
  })

  it('matches loopback entries for both families', () => {
    const matcher = createTrustedProxyMatcher(['127.0.0.1', '::1'])
    expect(matcher.contains('127.0.0.1')).toBe(true)
    expect(matcher.contains('::1')).toBe(true)
    expect(matcher.contains('::ffff:127.0.0.1')).toBe(true)
  })

  it('never matches a missing or malformed peer address', () => {
    const matcher = createTrustedProxyMatcher(['0.0.0.0/0'])
    expect(matcher.contains(undefined)).toBe(false)
    expect(matcher.contains('')).toBe(false)
    expect(matcher.contains('not-an-ip')).toBe(false)
  })

  it('refuses an empty list', () => {
    expect(() => createTrustedProxyMatcher([])).toThrow(/trustedProxies/)
  })

  it.each(['10.0.0.0/33', '10.0.0.0/-1', '10.0.0.0/8/8', 'fd00::/129', 'proxy.internal', '10.0.0', '10.0.0.0/', '10.0.0.0/08x'])(
    'refuses the malformed entry %s',
    (entry) => {
      expect(() => createTrustedProxyMatcher([entry])).toThrow(/trustedProxies/)
    }
  )
})

describe('isValidTrustedProxyEntry', () => {
  it('accepts addresses and ranges of both families', () => {
    expect(isValidTrustedProxyEntry('10.0.0.1')).toBe(true)
    expect(isValidTrustedProxyEntry('10.0.0.0/8')).toBe(true)
    expect(isValidTrustedProxyEntry('::1')).toBe(true)
    expect(isValidTrustedProxyEntry('fd00::/8')).toBe(true)
  })

  it('rejects hostnames and invalid prefixes', () => {
    expect(isValidTrustedProxyEntry('localhost')).toBe(false)
    expect(isValidTrustedProxyEntry('10.0.0.0/40')).toBe(false)
  })
})
