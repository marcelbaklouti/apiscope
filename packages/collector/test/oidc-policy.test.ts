import { describe, expect, it } from 'vitest'
import { createOidcAuthorizationPolicy } from '../src/auth/oidc-policy'

describe('createOidcAuthorizationPolicy', () => {
  it('refuses a configuration without any allow-list', () => {
    expect(() => createOidcAuthorizationPolicy({})).toThrow(/allowedEmails, allowedDomains or allowedSubjects/)
    expect(() => createOidcAuthorizationPolicy({ allowedEmails: [], allowedDomains: [], allowedSubjects: [] })).toThrow(
      /allowedEmails, allowedDomains or allowedSubjects/
    )
  })

  it('admits listed subjects regardless of email', () => {
    const policy = createOidcAuthorizationPolicy({ allowedSubjects: ['user-123'] })
    expect(policy.admits({ sub: 'user-123' })).toBe(true)
    expect(policy.admits({ sub: 'user-456', email: 'someone@example.com', email_verified: true })).toBe(false)
  })

  it('admits listed emails case-insensitively only when verified', () => {
    const policy = createOidcAuthorizationPolicy({ allowedEmails: ['Alice@Example.com'] })
    expect(policy.admits({ sub: 's1', email: 'alice@example.COM', email_verified: true })).toBe(true)
    expect(policy.admits({ sub: 's1', email: 'alice@example.com', email_verified: false })).toBe(false)
    expect(policy.admits({ sub: 's1', email: 'alice@example.com' })).toBe(false)
    expect(policy.admits({ sub: 's1', email: 'alice@example.com', email_verified: 'true' })).toBe(false)
    expect(policy.admits({ sub: 's1', email: 'bob@example.com', email_verified: true })).toBe(false)
  })

  it('admits verified emails whose domain is listed, without matching subdomains or lookalikes', () => {
    const policy = createOidcAuthorizationPolicy({ allowedDomains: ['example.com', '@Corp.Example'] })
    expect(policy.admits({ sub: 's1', email: 'carol@example.com', email_verified: true })).toBe(true)
    expect(policy.admits({ sub: 's1', email: 'dave@CORP.example', email_verified: true })).toBe(true)
    expect(policy.admits({ sub: 's1', email: 'eve@evil-example.com', email_verified: true })).toBe(false)
    expect(policy.admits({ sub: 's1', email: 'eve@sub.example.com', email_verified: true })).toBe(false)
    expect(policy.admits({ sub: 's1', email: 'eve@example.com.evil.io', email_verified: true })).toBe(false)
    expect(policy.admits({ sub: 's1', email: 'mallory@evil.io@example.com', email_verified: true })).toBe(false)
    expect(policy.admits({ sub: 's1', email: 'frank@example.com', email_verified: false })).toBe(false)
  })

  it('rejects claims without a subject', () => {
    const policy = createOidcAuthorizationPolicy({ allowedDomains: ['example.com'] })
    expect(policy.admits({ email: 'carol@example.com', email_verified: true })).toBe(false)
    expect(policy.admits({ sub: '', email: 'carol@example.com', email_verified: true })).toBe(false)
  })

  it('refuses malformed allow-list entries at startup', () => {
    expect(() => createOidcAuthorizationPolicy({ allowedEmails: ['not-an-email'] })).toThrow(/allowedEmails\[0\]/)
    expect(() => createOidcAuthorizationPolicy({ allowedDomains: ['user@example.com'] })).toThrow(/allowedDomains\[0\]/)
    expect(() => createOidcAuthorizationPolicy({ allowedSubjects: [''] })).toThrow(/allowedSubjects\[0\]/)
  })
})
