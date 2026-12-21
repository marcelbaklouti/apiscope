import { SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import { createOidcLoginStateCodec, oidcLoginStateAudience } from '../src/auth/oidc-login-state'
import { createSessionCodec, sessionIssuer } from '../src/auth/session'

const secret = new TextEncoder().encode('9b7e5c3a1f0d8e6c4a2b0f9e7d5c3b1a8f6e4d2c')
const loginState = { state: 'state-value', codeVerifier: 'verifier-value', nonce: 'nonce-value' }

describe('createOidcLoginStateCodec', () => {
  it('seals and opens the pending login state', async () => {
    const codec = createOidcLoginStateCodec(secret)
    const sealed = await codec.seal(loginState, 600)
    expect(await codec.open(sealed)).toEqual(loginState)
  })

  it('rejects tampered, foreign and expired values', async () => {
    const codec = createOidcLoginStateCodec(secret)
    const sealed = await codec.seal(loginState, 600)
    expect(await codec.open(`${sealed}x`)).toBeNull()
    expect(await codec.open('garbage')).toBeNull()
    const otherSecretCodec = createOidcLoginStateCodec(new TextEncoder().encode('0a1b2c3d4e5f60718293a4b5c6d7e8f9fedcba98'))
    expect(await otherSecretCodec.open(sealed)).toBeNull()
    const expired = await new SignJWT({ ...loginState })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(sessionIssuer)
      .setAudience(oidcLoginStateAudience)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 1200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 600)
      .sign(secret)
    expect(await codec.open(expired)).toBeNull()
  })

  it('cannot be confused with a dashboard session token', async () => {
    const loginStateCodec = createOidcLoginStateCodec(secret)
    const sessionCodec = createSessionCodec(secret)
    const sealed = await loginStateCodec.seal(loginState, 600)
    expect(await sessionCodec.verify(sealed)).toBeNull()
    const sessionToken = await sessionCodec.issue({ mode: 'oidc', subject: 's', displayName: 'S' }, 600)
    expect(await loginStateCodec.open(sessionToken)).toBeNull()
  })
})
