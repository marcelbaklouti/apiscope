import { SignJWT, decodeJwt, decodeProtectedHeader } from 'jose'
import { describe, expect, it } from 'vitest'
import { assertStrongSessionSecret, createSessionCodec, sessionAudience, sessionIssuer } from '../src/auth/session'

const strongSecret = 'f3a9c1e07b5d4a2e9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f'
const secretBytes = new TextEncoder().encode(strongSecret)

describe('assertStrongSessionSecret', () => {
  it('accepts a random secret of at least 32 bytes', () => {
    expect(() => assertStrongSessionSecret(strongSecret)).not.toThrow()
  })

  it('refuses a secret shorter than 32 bytes with an actionable message', () => {
    expect(() => assertStrongSessionSecret('short-but-random-9f8e7d6c5b4a')).toThrow(/at least 32 bytes.*openssl rand -hex 32/)
  })

  it.each([
    'change-me-to-a-long-random-string',
    'CHANGE-ME-TO-A-LONG-RANDOM-STRING',
    'changeme',
    'change-me',
    'secret',
    'please-change-me-before-going-to-production-0123'
  ])('refuses the placeholder %s', (placeholder) => {
    expect(() => assertStrongSessionSecret(placeholder)).toThrow(/placeholder|at least 32 bytes/)
  })

  it('refuses a long secret that is a known placeholder', () => {
    expect(() => assertStrongSessionSecret('change-me-to-a-long-random-string')).toThrow(/placeholder/)
  })

  it('refuses a long secret made of very few distinct characters', () => {
    expect(() => assertStrongSessionSecret('a'.repeat(64))).toThrow(/random/)
  })

  it('never echoes the secret in the error message', () => {
    const weakSecret = 'weak-secret-value'
    try {
      assertStrongSessionSecret(weakSecret)
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).not.toContain(weakSecret)
    }
  })
})

describe('createSessionCodec', () => {
  it('refuses to start with a weak secret', () => {
    expect(() => createSessionCodec(new TextEncoder().encode('changeme'))).toThrow(/session secret/)
  })

  it('round-trips claims and rejects tampering', async () => {
    const codec = createSessionCodec(secretBytes)
    const token = await codec.issue({ subject: 'u1', displayName: 'User One', mode: 'password', credentialVersion: 'v1' }, 3600)
    expect(await codec.verify(token)).toEqual({
      subject: 'u1',
      displayName: 'User One',
      mode: 'password',
      credentialVersion: 'v1',
      sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      issuedAt: expect.any(Number),
      expiresAt: expect.any(Number)
    })
    expect(await codec.verify(`${token}tampered`)).toBeNull()
    expect(await codec.verify('not-a-jwt')).toBeNull()
  })

  it('signs with HS256 and sets issuer and audience', async () => {
    const codec = createSessionCodec(secretBytes)
    const token = await codec.issue({ subject: 'u1', displayName: 'User One', mode: 'password', credentialVersion: 'v1' }, 3600)
    expect(decodeProtectedHeader(token).alg).toBe('HS256')
    const payload = decodeJwt(token)
    expect(payload.iss).toBe(sessionIssuer)
    expect(payload.aud).toBe(sessionAudience)
  })

  it('rejects a token signed with the same secret but another algorithm', async () => {
    const codec = createSessionCodec(secretBytes)
    const token = await new SignJWT({ displayName: 'Mallory' })
      .setProtectedHeader({ alg: 'HS512' })
      .setSubject('mallory')
      .setIssuer(sessionIssuer)
      .setAudience(sessionAudience)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secretBytes)
    expect(await codec.verify(token)).toBeNull()
  })

  it('rejects a token without the expected issuer', async () => {
    const codec = createSessionCodec(secretBytes)
    const token = await new SignJWT({ displayName: 'Mallory' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('mallory')
      .setAudience(sessionAudience)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secretBytes)
    expect(await codec.verify(token)).toBeNull()
  })

  it('rejects a token issued for another audience', async () => {
    const codec = createSessionCodec(secretBytes)
    const token = await new SignJWT({ displayName: 'Mallory' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('mallory')
      .setIssuer(sessionIssuer)
      .setAudience('apiscope-oidc-login')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secretBytes)
    expect(await codec.verify(token)).toBeNull()
  })

  it('rejects a session issued before session ids existed', async () => {
    const codec = createSessionCodec(secretBytes)
    const token = await new SignJWT({ displayName: 'User One' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('u1')
      .setIssuer(sessionIssuer)
      .setAudience(sessionAudience)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secretBytes)
    expect(await codec.verify(token)).toBeNull()
  })

  it('rejects an expired token', async () => {
    const codec = createSessionCodec(secretBytes)
    const token = await new SignJWT({ displayName: 'Old' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('old')
      .setIssuer(sessionIssuer)
      .setAudience(sessionAudience)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(secretBytes)
    expect(await codec.verify(token)).toBeNull()
  })
})
