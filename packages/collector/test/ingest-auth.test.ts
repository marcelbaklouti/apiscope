import * as crypto from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNoneIngestAuthenticator, createTokenIngestAuthenticator } from '../src/auth/ingest-auth'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) }
})

function request(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

describe('createNoneIngestAuthenticator', () => {
  it('derives app from header and never rejects', () => {
    const authenticator = createNoneIngestAuthenticator()
    expect(authenticator.authenticate(request({ 'x-apiscope-app': 'web' }))).toEqual({ appName: 'web' })
    expect(authenticator.authenticate(request({}))).toEqual({ appName: '' })
  })
})

describe('createTokenIngestAuthenticator', () => {
  const authenticator = createTokenIngestAuthenticator([
    { appName: 'web', token: 'token-web' },
    { appName: 'api', token: 'token-api' }
  ])

  it('accepts a valid bearer token and returns the authoritative app', () => {
    expect(authenticator.authenticate(request({ authorization: 'Bearer token-web', 'x-apiscope-app': 'spoofed' }))).toEqual({
      appName: 'web'
    })
  })

  it('accepts the x-apiscope-token header', () => {
    expect(authenticator.authenticate(request({ 'x-apiscope-token': 'token-api' }))).toEqual({ appName: 'api' })
  })

  it('rejects a missing or wrong token', () => {
    expect(authenticator.authenticate(request({}))).toBeNull()
    expect(authenticator.authenticate(request({ authorization: 'Bearer nope' }))).toBeNull()
  })

  describe('constant-time comparison', () => {
    beforeEach(() => {
      vi.mocked(crypto.timingSafeEqual).mockClear()
    })

    it('compares fixed-length sha256 digests so the token length does not leak', () => {
      expect(authenticator.authenticate(request({ authorization: 'Bearer x' }))).toBeNull()
      expect(authenticator.authenticate(request({ authorization: `Bearer ${'y'.repeat(500)}` }))).toBeNull()
      const comparedLengths = vi.mocked(crypto.timingSafeEqual).mock.calls.flatMap(([left, right]) => [
        (left as Buffer).byteLength,
        (right as Buffer).byteLength
      ])
      expect(comparedLengths.length).toBeGreaterThan(0)
      expect(new Set(comparedLengths)).toEqual(new Set([32]))
    })

    it('compares against every configured token even after a match', () => {
      expect(authenticator.authenticate(request({ authorization: 'Bearer token-web' }))).toEqual({ appName: 'web' })
      expect(vi.mocked(crypto.timingSafeEqual)).toHaveBeenCalledTimes(2)
    })

    it('rejects an empty presented token', () => {
      expect(authenticator.authenticate(request({ authorization: 'Bearer ' }))).toBeNull()
      expect(authenticator.authenticate(request({ 'x-apiscope-token': '' }))).toBeNull()
    })

    it('refuses an empty configured token at startup', () => {
      expect(() => createTokenIngestAuthenticator([{ appName: 'misconfigured', token: '' }])).toThrow(/misconfigured/)
    })
  })
})
