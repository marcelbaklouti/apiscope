import { createHash } from 'node:crypto'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect as connectSocket, type AddressInfo } from 'node:net'
import * as argon2 from 'argon2'
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose'
import { allowInsecureRequests } from 'openid-client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDashboardAuthenticator, passwordCredentialVersion, type DashboardAuthenticator, type DashboardAuthenticatorOptions } from '../src/auth/dashboard-auth'
import { createDecoyHashSelector } from '../src/auth/password-hash'
import { createSessionCodec } from '../src/auth/session'
import { createInProcessSharedState } from '../src/live/shared-state'

vi.mock('argon2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('argon2')>()
  return { ...actual, hash: vi.fn(actual.hash), verify: vi.fn(actual.verify) }
})

const sessionSecret = 'c0ffee5ca1ab1e0ddba11deadbeef0123456789abcdef'

function request(headers: Record<string, string>, remoteAddress?: string): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage
}

const openServers: Server[] = []

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>): Promise<string> {
  const server = createServer((incoming, outgoing) => {
    Promise.resolve(handler(incoming, outgoing)).catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(500)
      outgoing.end()
    })
  })
  openServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function serveAuthenticator(authenticator: DashboardAuthenticator): Promise<string> {
  return listen(async (incoming, outgoing) => {
    const url = new URL(incoming.url ?? '/', 'http://127.0.0.1')
    const handler = authenticator.routes.get(`${incoming.method} ${url.pathname}`)
    if (handler === undefined) {
      outgoing.writeHead(404)
      outgoing.end()
      return
    }
    await handler(incoming, outgoing, url)
  })
}

afterAll(async () => {
  await Promise.all(openServers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

function cookieNamed(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`))
}

function cookieValue(setCookie: string | undefined): string {
  return setCookie?.split(';')[0]?.split('=').slice(1).join('=') ?? ''
}

describe('none authenticator', () => {
  it('returns a static anonymous identity', async () => {
    const authenticator = await createDashboardAuthenticator({ mode: 'none' })
    expect(await authenticator.authenticate(request({}))).toEqual({ subject: 'anonymous', displayName: 'anonymous' })
  })
})

describe('proxy authenticator', () => {
  const proxyConfig = {
    mode: 'proxy' as const,
    userHeader: 'X-Forwarded-User',
    nameHeader: 'x-forwarded-name',
    trustedProxies: ['10.0.0.0/24', 'fd00::/8']
  }

  it('reads identity from the header when the peer is a trusted proxy', async () => {
    const authenticator = await createDashboardAuthenticator(proxyConfig)
    expect(await authenticator.authenticate(request({ 'x-forwarded-user': 'alice', 'x-forwarded-name': 'Alice A' }, '10.0.0.7'))).toEqual({
      subject: 'alice',
      displayName: 'Alice A'
    })
    expect(await authenticator.authenticate(request({ 'x-forwarded-user': 'bob' }, 'fd00::12'))).toEqual({
      subject: 'bob',
      displayName: 'bob'
    })
    expect(await authenticator.authenticate(request({}, '10.0.0.7'))).toBeNull()
  })

  it('accepts trusted proxies that connect over IPv4-mapped IPv6', async () => {
    const authenticator = await createDashboardAuthenticator(proxyConfig)
    expect(await authenticator.authenticate(request({ 'x-forwarded-user': 'alice' }, '::ffff:10.0.0.1'))).toEqual({
      subject: 'alice',
      displayName: 'alice'
    })
  })

  it('ignores the identity header from any other peer', async () => {
    const authenticator = await createDashboardAuthenticator(proxyConfig)
    expect(await authenticator.authenticate(request({ 'x-forwarded-user': 'admin' }, '203.0.113.9'))).toBeNull()
    expect(await authenticator.authenticate(request({ 'x-forwarded-user': 'admin' }, '::ffff:10.0.1.1'))).toBeNull()
    expect(await authenticator.authenticate(request({ 'x-forwarded-user': 'admin' }))).toBeNull()
  })

  it('ignores an empty identity header', async () => {
    const authenticator = await createDashboardAuthenticator(proxyConfig)
    expect(await authenticator.authenticate(request({ 'x-forwarded-user': '' }, '10.0.0.7'))).toBeNull()
  })

  it('refuses to start without trustedProxies', async () => {
    await expect(createDashboardAuthenticator({ mode: 'proxy', userHeader: 'x-forwarded-user', trustedProxies: [] })).rejects.toThrow(/trustedProxies/)
    await expect(
      createDashboardAuthenticator({ mode: 'proxy', userHeader: 'x-forwarded-user', trustedProxies: ['proxy.internal'] })
    ).rejects.toThrow(/trustedProxies\[0\]/)
  })
})

describe('password authenticator', () => {
  let passwordHash: string

  beforeAll(async () => {
    passwordHash = await argon2.hash('correct horse')
  })

  beforeEach(() => {
    vi.mocked(argon2.verify).mockClear()
    vi.mocked(argon2.hash).mockClear()
  })

  async function passwordAuthenticator(options?: DashboardAuthenticatorOptions): Promise<DashboardAuthenticator> {
    return createDashboardAuthenticator({ mode: 'password', sessionSecret, users: [{ username: 'bob', passwordHash, displayName: 'Bob' }] }, options)
  }

  function login(baseUrl: string, body: unknown, contentType = 'application/json'): Promise<Response> {
    return fetch(`${baseUrl}/auth/login`, { method: 'POST', headers: { 'content-type': contentType }, body: JSON.stringify(body) })
  }

  it('refuses to start with a weak session secret', async () => {
    await expect(createDashboardAuthenticator({ mode: 'password', sessionSecret: 'changeme', users: [] })).rejects.toThrow(/session secret/)
    await expect(
      createDashboardAuthenticator({ mode: 'password', sessionSecret: 'change-me-to-a-long-random-string', users: [] })
    ).rejects.toThrow(/placeholder/)
  })

  it('accepts a valid session cookie and rejects a missing one', async () => {
    const authenticator = await passwordAuthenticator()
    expect(await authenticator.authenticate(request({}))).toBeNull()
    const codec = createSessionCodec(new TextEncoder().encode(sessionSecret))
    const credentialVersion = passwordCredentialVersion(sessionSecret, { username: 'bob', passwordHash })
    const token = await codec.issue({ subject: 'bob', displayName: 'Bob', mode: 'password', credentialVersion }, 3600)
    expect(await authenticator.authenticate(request({ cookie: `apiscope_session=${token}` }))).toEqual({ subject: 'bob', displayName: 'Bob' })
  })

  it('issues a session for valid credentials', async () => {
    const authenticator = await passwordAuthenticator()
    const baseUrl = await serveAuthenticator(authenticator)
    const response = await login(baseUrl, { username: 'bob', password: 'correct horse' })
    expect(response.status).toBe(200)
    const sessionToken = cookieValue(cookieNamed(response, 'apiscope_session'))
    expect(await authenticator.authenticate(request({ cookie: `apiscope_session=${sessionToken}` }))).toEqual({ subject: 'bob', displayName: 'Bob' })
  })

  it('accepts application/json with parameters', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const response = await login(baseUrl, { username: 'bob', password: 'correct horse' }, 'Application/JSON; charset=utf-8')
    expect(response.status).toBe(200)
  })

  it('verifies unknown usernames against a dummy hash so timing does not reveal valid usernames', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const firstResponse = await login(baseUrl, { username: 'nobody', password: 'whatever' })
    const secondResponse = await login(baseUrl, { username: 'someone-else', password: 'whatever' })
    expect(firstResponse.status).toBe(401)
    expect(secondResponse.status).toBe(401)
    const verifiedHashes = vi.mocked(argon2.verify).mock.calls.map(([hashToVerify]) => hashToVerify)
    expect(verifiedHashes).toHaveLength(2)
    for (const verifiedHash of verifiedHashes) {
      expect(verifiedHash).toMatch(/^\$argon2id\$/)
      expect(verifiedHash).not.toBe(passwordHash)
    }
  })

  it('answers 401 without a session for a wrong password', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const response = await login(baseUrl, { username: 'bob', password: 'wrong' })
    expect(response.status).toBe(401)
    expect(cookieNamed(response, 'apiscope_session')).toBeUndefined()
  })

  it('requires application/json so cross-site forms cannot log a victim in', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const formResponse = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'username=bob&password=correct+horse'
    })
    expect(formResponse.status).toBe(415)
    const textResponse = await login(baseUrl, { username: 'bob', password: 'correct horse' }, 'text/plain')
    expect(textResponse.status).toBe(415)
    const lookalikeResponse = await login(baseUrl, { username: 'bob', password: 'correct horse' }, 'application/jsonp')
    expect(lookalikeResponse.status).toBe(415)
    expect(vi.mocked(argon2.verify)).not.toHaveBeenCalled()
  })

  it('answers 400 for a body that is not a JSON object', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const response = await fetch(`${baseUrl}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' })
    expect(response.status).toBe(400)
    const arrayResponse = await login(baseUrl, ['bob', 'correct horse'])
    expect(arrayResponse.status).toBe(400)
  })

  it('answers 413 for a body larger than 8 KB', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const response = await login(baseUrl, { username: 'bob', password: 'x'.repeat(9000) })
    expect(response.status).toBe(413)
    expect(vi.mocked(argon2.verify)).not.toHaveBeenCalled()
  })

  it('gives up on a login body that never arrives and frees its place', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator({ loginThrottle: { maxFailures: 1, bodyTimeoutMs: 100 } }))
    const stalledBody = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(new TextEncoder().encode('{')) })
    const stalled = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stalledBody,
      duplex: 'half'
    } as RequestInit)
    expect(stalled.status).toBe(408)
    expect((await login(baseUrl, { username: 'bob', password: 'correct horse' })).status).toBe(200)
  })

  it('answers 413 for an oversized chunked body without content-length', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const oversizedChunk = new TextEncoder().encode(JSON.stringify({ username: 'bob', password: 'y'.repeat(4096) }))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 4; index += 1) controller.enqueue(oversizedChunk)
        controller.close()
      }
    })
    const response = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      duplex: 'half'
    } as RequestInit)
    expect(response.status).toBe(413)
  })

  it('throttles repeated failures from one client with 429 and retry-after', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator({ loginThrottle: { maxFailures: 3, windowMs: 60_000 } }))
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await login(baseUrl, { username: 'bob', password: `wrong-${attempt}` })).status).toBe(401)
    }
    vi.mocked(argon2.verify).mockClear()
    const throttledResponse = await login(baseUrl, { username: 'bob', password: 'correct horse' })
    expect(throttledResponse.status).toBe(429)
    const retryAfter = Number(throttledResponse.headers.get('retry-after'))
    expect(retryAfter).toBeGreaterThan(0)
    expect(retryAfter).toBeLessThanOrEqual(60)
    expect(cookieNamed(throttledResponse, 'apiscope_session')).toBeUndefined()
    expect(vi.mocked(argon2.verify)).not.toHaveBeenCalled()
  })

  it('resets the failure count after a successful login', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator({ loginThrottle: { maxFailures: 2, windowMs: 60_000 } }))
    expect((await login(baseUrl, { username: 'bob', password: 'wrong' })).status).toBe(401)
    expect((await login(baseUrl, { username: 'bob', password: 'correct horse' })).status).toBe(200)
    expect((await login(baseUrl, { username: 'bob', password: 'wrong' })).status).toBe(401)
    expect((await login(baseUrl, { username: 'bob', password: 'correct horse' })).status).toBe(200)
  })

  async function heldLogin(baseUrl: string, body: unknown, headers: Record<string, string> = {}): Promise<{ finish: () => Promise<number>; status: Promise<number> }> {
    const payload = JSON.stringify(body)
    const { hostname, port } = new URL(baseUrl)
    const outgoing = httpRequest({ host: hostname, port, path: '/auth/login', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers } })
    const status = new Promise<number>((resolve, reject) => {
      outgoing.once('response', (incoming) => {
        incoming.resume()
        resolve(incoming.statusCode ?? 0)
      })
      outgoing.once('error', reject)
    })
    outgoing.flushHeaders()
    return {
      status,
      finish: () => {
        outgoing.end(payload)
        return status
      }
    }
  }

  it('counts attempts whose bodies are held back, so a parallel burst cannot exceed the budget', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator({ loginThrottle: { maxFailures: 3 } }))
    const attempts = await Promise.all(Array.from({ length: 12 }, (_, index) => heldLogin(baseUrl, { username: 'bob', password: `guess-${index}` })))
    await new Promise((resolve) => setTimeout(resolve, 100))
    const statuses = await Promise.all(attempts.map((attempt) => attempt.finish().catch(() => 429)))
    expect(vi.mocked(argon2.verify)).toHaveBeenCalledTimes(3)
    expect(statuses.filter((status) => status === 401)).toHaveLength(3)
    expect(statuses.filter((status) => status === 429)).toHaveLength(9)
  })

  it('releases the slot of a client that disconnects before sending its body', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator({ loginThrottle: { maxFailures: 1 } }))
    const { hostname, port } = new URL(baseUrl)
    const socket = connectSocket(Number(port), hostname)
    socket.write('POST /auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{')
    await vi.waitFor(async () => expect((await login(baseUrl, { username: 'bob', password: 'correct horse' })).status).toBe(429))
    socket.destroy()
    await vi.waitFor(async () => expect((await login(baseUrl, { username: 'bob', password: 'correct horse' })).status).toBe(200))
  })

  it('does not let a valid account reset the failures recorded against another one', async () => {
    const malloryHash = await argon2.hash('mallory password')
    const authenticator = await createDashboardAuthenticator(
      { mode: 'password', sessionSecret, users: [{ username: 'bob', passwordHash }, { username: 'mallory', passwordHash: malloryHash }] },
      { loginThrottle: { maxFailures: 3 } }
    )
    const baseUrl = await serveAuthenticator(authenticator)
    for (let round = 0; round < 2; round += 1) {
      expect((await login(baseUrl, { username: 'bob', password: 'wrong' })).status).toBe(401)
      expect((await login(baseUrl, { username: 'mallory', password: 'mallory password' })).status).toBe(200)
    }
    expect((await login(baseUrl, { username: 'bob', password: 'wrong' })).status).toBe(401)
    expect((await login(baseUrl, { username: 'bob', password: 'wrong' })).status).toBe(429)
  })

  it('shares the login budget between replicas', async () => {
    const sharedState = createInProcessSharedState()
    const replicas = await Promise.all(
      Array.from({ length: 3 }, async () => serveAuthenticator(await passwordAuthenticator({ sharedState, loginThrottle: { maxFailures: 2 } })))
    )
    const statuses: number[] = []
    for (const replica of replicas) statuses.push((await login(replica, { username: 'bob', password: 'wrong' })).status)
    expect(statuses).toEqual([401, 401, 429])
  })

  it('caps concurrent password verifications and answers 503 when the queue is full', async () => {
    const releases: Array<() => void> = []
    vi.mocked(argon2.verify).mockImplementation(() => new Promise((resolve) => releases.push(() => resolve(false))))
    try {
      const baseUrl = await serveAuthenticator(
        await passwordAuthenticator({ loginThrottle: { maxFailures: 100, maxConcurrentVerifications: 2, maxQueuedVerifications: 1 } })
      )
      const waiting = Array.from({ length: 3 }, () => login(baseUrl, { username: 'bob', password: 'wrong' }))
      await vi.waitFor(async () => {
        const overflow = await login(baseUrl, { username: 'bob', password: 'wrong' }, 'application/json')
        expect(overflow.status).toBe(503)
        expect(overflow.headers.get('retry-after')).toBe('2')
      })
      expect(vi.mocked(argon2.verify)).toHaveBeenCalledTimes(2)
      releases.splice(0).forEach((release) => release())
      await vi.waitFor(() => expect(releases).toHaveLength(1))
      releases.splice(0).forEach((release) => release())
      expect((await Promise.all(waiting)).map((response) => response.status)).toEqual([401, 401, 401])
    } finally {
      const actual = await vi.importActual<typeof import('argon2')>('argon2')
      vi.mocked(argon2.verify).mockImplementation(actual.verify)
    }
  })

  function forwardedLogin(baseUrl: string, forwardedFor: string, password: string): Promise<Response> {
    return fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
      body: JSON.stringify({ username: 'bob', password })
    })
  }

  it('throttles the forwarded client instead of a trusted proxy', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator({ trustedProxies: ['127.0.0.1'], loginThrottle: { maxFailures: 1 } }))
    expect((await forwardedLogin(baseUrl, '203.0.113.9', 'wrong')).status).toBe(401)
    expect((await forwardedLogin(baseUrl, '198.51.100.7, 203.0.113.9', 'wrong')).status).toBe(429)
    expect((await forwardedLogin(baseUrl, '198.51.100.7', 'correct horse')).status).toBe(200)
  })

  it('ignores X-Forwarded-For without trusted proxies and says how to configure them once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const baseUrl = await serveAuthenticator(await passwordAuthenticator({ loginThrottle: { maxFailures: 1 } }))
    expect((await forwardedLogin(baseUrl, '203.0.113.9', 'wrong')).status).toBe(401)
    expect((await forwardedLogin(baseUrl, '198.51.100.7', 'wrong')).status).toBe(429)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('production.trustedProxies')
    warn.mockRestore()
  })

  it('refuses to start with a password hash that is not argon2 and does not echo it', async () => {
    for (const badHash of ['$2b$12$abcdefghijklmnopqrstuuJrSx1t3Rk6b0Q7hJk1o7yB2c3d4e5f6', 'plain-text-password', '=65536,t=3,p=4']) {
      const failure = await createDashboardAuthenticator({ mode: 'password', sessionSecret, users: [{ username: 'bob', passwordHash: badHash }] }).catch((error: unknown) => error)
      expect(String(failure)).toMatch(/users\[0\]\.passwordHash is not an argon2 hash/)
      expect(String(failure)).not.toContain(badHash)
    }
  })

  it('checks unknown usernames at the cost of the configured hashes', async () => {
    const cheapHash = await argon2.hash('correct horse', { memoryCost: 4096, timeCost: 3, parallelism: 1, hashLength: 24 })
    const baseUrl = await serveAuthenticator(await createDashboardAuthenticator({ mode: 'password', sessionSecret, users: [{ username: 'bob', passwordHash: cheapHash }] }))
    vi.mocked(argon2.verify).mockClear()
    expect((await login(baseUrl, { username: 'nobody', password: 'x' })).status).toBe(401)
    const verifiedHash = String(vi.mocked(argon2.verify).mock.calls[0]?.[0])
    const costPrefix = cheapHash.split('$').slice(0, 4).join('$')
    expect(verifiedHash.startsWith(`${costPrefix}$`)).toBe(true)
    expect(verifiedHash).toHaveLength(cheapHash.length)
    expect(verifiedHash).not.toBe(cheapHash)
    expect(await argon2.verify(verifiedHash, 'x')).toBe(false)
  })

  it('answers the same unknown username at a stable cost when hashes differ', async () => {
    const cheapHash = await argon2.hash('x', { memoryCost: 4096, parallelism: 1 })
    const select = createDecoyHashSelector([passwordHash, cheapHash], sessionSecret)
    const costsSeen = new Set<string | undefined>()
    for (let index = 0; index < 50; index += 1) {
      expect(select(`user-${index}`)).toBe(select(`user-${index}`))
      costsSeen.add(select(`user-${index}`).split('$')[3])
    }
    expect(costsSeen.size).toBe(2)
  })

  async function sessionCookieFor(baseUrl: string): Promise<string> {
    const response = await login(baseUrl, { username: 'bob', password: 'correct horse' })
    return `apiscope_session=${cookieValue(cookieNamed(response, 'apiscope_session'))}`
  }

  it('revokes the session on logout, on every replica', async () => {
    const sharedState = createInProcessSharedState()
    const authenticator = await passwordAuthenticator({ sharedState })
    const otherReplica = await passwordAuthenticator({ sharedState })
    const baseUrl = await serveAuthenticator(authenticator)
    const cookie = await sessionCookieFor(baseUrl)
    const otherCookie = await sessionCookieFor(baseUrl)
    expect(await otherReplica.authenticate(request({ cookie }))).not.toBeNull()
    await fetch(`${baseUrl}/auth/logout`, { method: 'POST', headers: { cookie } })
    expect(await authenticator.authenticate(request({ cookie }))).toBeNull()
    expect(await otherReplica.authenticate(request({ cookie }))).toBeNull()
    expect(await authenticator.authenticate(request({ cookie: otherCookie }))).not.toBeNull()
  })

  it('does not revive a logged out session after a restart without shared state', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const cookie = await sessionCookieFor(baseUrl)
    await fetch(`${baseUrl}/auth/logout`, { method: 'POST', headers: { cookie } })
    vi.useFakeTimers({ now: Date.now() + 2000, toFake: ['Date'] })
    try {
      const restarted = await passwordAuthenticator()
      expect(await restarted.authenticate(request({ cookie }))).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends the sessions of a removed user and of a changed password', async () => {
    const sharedState = createInProcessSharedState()
    const cookie = await sessionCookieFor(await serveAuthenticator(await passwordAuthenticator({ sharedState })))
    const afterRemoval = await createDashboardAuthenticator({ mode: 'password', sessionSecret, users: [] }, { sharedState })
    expect(await afterRemoval.authenticate(request({ cookie }))).toBeNull()
    const newHash = await argon2.hash('another password')
    const afterChange = await createDashboardAuthenticator({ mode: 'password', sessionSecret, users: [{ username: 'bob', passwordHash: newHash }] }, { sharedState })
    expect(await afterChange.authenticate(request({ cookie }))).toBeNull()
    expect(await (await passwordAuthenticator({ sharedState })).authenticate(request({ cookie }))).not.toBeNull()
  })

  it('clears the session cookie on logout', async () => {
    const baseUrl = await serveAuthenticator(await passwordAuthenticator())
    const response = await fetch(`${baseUrl}/auth/logout`, { method: 'POST' })
    expect(response.status).toBe(200)
    expect(cookieNamed(response, 'apiscope_session')).toMatch(/Max-Age=0/)
  })
})

interface FakeIdentityProvider {
  issuer: string
  clientId: string
  idTokenClaims: Record<string, unknown>
  nonceOverride: string | null
  lastCodeVerifier: string | null
}

describe('oidc authenticator', () => {
  const clientId = 'apiscope-dashboard-client'
  const redirectUri = 'https://dashboard.example/auth/callback'
  let identityProvider: FakeIdentityProvider
  let signingKey: CryptoKey
  let publicJwk: JWK
  const authorizationRequests = new Map<string, { nonce: string; codeChallenge: string }>()
  const discoveryOptions: DashboardAuthenticatorOptions = { oidcDiscovery: { execute: [allowInsecureRequests] } }

  beforeAll(async () => {
    const keyPair = await generateKeyPair('RS256')
    signingKey = keyPair.privateKey
    publicJwk = { ...(await exportJWK(keyPair.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' }
    identityProvider = { issuer: '', clientId, idTokenClaims: {}, nonceOverride: null, lastCodeVerifier: null }
    identityProvider.issuer = await listen(async (incoming, outgoing) => {
      const url = new URL(incoming.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/.well-known/openid-configuration') {
        outgoing.writeHead(200, { 'content-type': 'application/json' })
        outgoing.end(
          JSON.stringify({
            issuer: identityProvider.issuer,
            authorization_endpoint: `${identityProvider.issuer}/authorize`,
            token_endpoint: `${identityProvider.issuer}/token`,
            jwks_uri: `${identityProvider.issuer}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
            code_challenge_methods_supported: ['S256']
          })
        )
        return
      }
      if (url.pathname === '/jwks') {
        outgoing.writeHead(200, { 'content-type': 'application/json' })
        outgoing.end(JSON.stringify({ keys: [publicJwk] }))
        return
      }
      if (url.pathname === '/token' && incoming.method === 'POST') {
        const chunks: Buffer[] = []
        for await (const chunk of incoming) chunks.push(chunk as Buffer)
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
        const code = form.get('code') ?? ''
        const codeVerifier = form.get('code_verifier') ?? ''
        identityProvider.lastCodeVerifier = codeVerifier
        const authorization = authorizationRequests.get(code)
        const expectedChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
        if (authorization === undefined || authorization.codeChallenge !== expectedChallenge) {
          outgoing.writeHead(400, { 'content-type': 'application/json' })
          outgoing.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        const idToken = await new SignJWT({ nonce: identityProvider.nonceOverride ?? authorization.nonce, ...identityProvider.idTokenClaims })
          .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
          .setIssuer(identityProvider.issuer)
          .setAudience(clientId)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(signingKey)
        outgoing.writeHead(200, { 'content-type': 'application/json' })
        outgoing.end(JSON.stringify({ access_token: 'access-token', token_type: 'Bearer', expires_in: 300, id_token: idToken }))
        return
      }
      outgoing.writeHead(404)
      outgoing.end()
    })
  })

  beforeEach(() => {
    identityProvider.idTokenClaims = { sub: 'user-1', email: 'carol@example.com', email_verified: true, name: 'Carol' }
    identityProvider.nonceOverride = null
    identityProvider.lastCodeVerifier = null
    authorizationRequests.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function oidcAuthenticator(policy: { allowedEmails?: string[]; allowedDomains?: string[]; allowedSubjects?: string[] }, overrides: { redirectUri?: string } = {}) {
    return createDashboardAuthenticator(
      {
        mode: 'oidc',
        sessionSecret,
        issuer: identityProvider.issuer,
        clientId,
        clientSecret: 'client-secret',
        redirectUri: overrides.redirectUri ?? redirectUri,
        ...policy
      },
      discoveryOptions
    )
  }

  async function beginLogin(baseUrl: string): Promise<{ loginCookie: string; state: string; code: string; response: Response }> {
    const response = await fetch(`${baseUrl}/auth/login`, { redirect: 'manual' })
    const authorizationUrl = new URL(response.headers.get('location') ?? '')
    const state = authorizationUrl.searchParams.get('state') ?? ''
    const nonce = authorizationUrl.searchParams.get('nonce') ?? ''
    const codeChallenge = authorizationUrl.searchParams.get('code_challenge') ?? ''
    const code = `code-${authorizationRequests.size}`
    authorizationRequests.set(code, { nonce, codeChallenge })
    const loginCookie = cookieValue(cookieNamed(response, 'apiscope_oidc'))
    return { loginCookie, state, code, response }
  }

  function callback(baseUrl: string, query: Record<string, string>, loginCookie: string | null): Promise<Response> {
    const headers: Record<string, string> = loginCookie === null ? {} : { cookie: `apiscope_oidc=${loginCookie}` }
    return fetch(`${baseUrl}/auth/callback?${new URLSearchParams(query).toString()}`, { redirect: 'manual', headers })
  }

  it('refuses to start without an authorization policy', async () => {
    await expect(oidcAuthenticator({})).rejects.toThrow(/allowedEmails, allowedDomains or allowedSubjects/)
    await expect(oidcAuthenticator({ allowedEmails: [], allowedDomains: [], allowedSubjects: [] })).rejects.toThrow(/authorization policy/)
  })

  it('refuses to start with a weak session secret', async () => {
    await expect(
      createDashboardAuthenticator(
        { mode: 'oidc', sessionSecret: 'secret', issuer: identityProvider.issuer, clientId, clientSecret: 'x', redirectUri, allowedDomains: ['example.com'] },
        discoveryOptions
      )
    ).rejects.toThrow(/session secret/)
  })

  it('stores state, PKCE verifier and nonce in a short-lived signed HttpOnly cookie scoped to /auth', async () => {
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'] }))
    const { response, state } = await beginLogin(baseUrl)
    expect(response.status).toBe(302)
    const authorizationUrl = new URL(response.headers.get('location') ?? '')
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorizationUrl.searchParams.get('nonce')).toMatch(/.{20,}/)
    expect(state).toMatch(/.{20,}/)
    const setCookie = cookieNamed(response, 'apiscope_oidc') ?? ''
    expect(setCookie).toMatch(/HttpOnly/i)
    expect(setCookie).toMatch(/SameSite=Lax/i)
    expect(setCookie).toMatch(/Path=\/auth(;|$)/)
    expect(setCookie).toMatch(/Secure/)
    const maxAge = Number(/Max-Age=(\d+)/.exec(setCookie)?.[1])
    expect(maxAge).toBeGreaterThan(0)
    expect(maxAge).toBeLessThanOrEqual(600)
  })

  it('omits Secure on the login cookie when the redirect uri is plain http', async () => {
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'] }, { redirectUri: 'http://127.0.0.1:4620/auth/callback' }))
    const { response } = await beginLogin(baseUrl)
    expect(cookieNamed(response, 'apiscope_oidc')).not.toMatch(/Secure/)
  })

  it('completes the login for an admitted identity, clears the login cookie and issues a session', async () => {
    const authenticator = await oidcAuthenticator({ allowedDomains: ['example.com'] })
    const baseUrl = await serveAuthenticator(authenticator)
    const { loginCookie, state, code } = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { code, state }, loginCookie)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/')
    expect(identityProvider.lastCodeVerifier).toMatch(/.{43,}/)
    expect(cookieNamed(response, 'apiscope_oidc')).toMatch(/Max-Age=0/)
    const sessionToken = cookieValue(cookieNamed(response, 'apiscope_session'))
    expect(await authenticator.authenticate(request({ cookie: `apiscope_session=${sessionToken}` }))).toEqual({ subject: 'user-1', displayName: 'Carol' })
  })

  it('rechecks the allow-list for existing sessions', async () => {
    const before = await oidcAuthenticator({ allowedDomains: ['example.com'] })
    const baseUrl = await serveAuthenticator(before)
    const { loginCookie, state, code } = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { code, state }, loginCookie)
    const cookie = `apiscope_session=${cookieValue(cookieNamed(response, 'apiscope_session'))}`
    expect(await before.authenticate(request({ cookie }))).not.toBeNull()
    const after = await oidcAuthenticator({ allowedEmails: ['someone-else@example.com'] })
    expect(await after.authenticate(request({ cookie }))).toBeNull()
  })

  it('admits an identity by subject', async () => {
    identityProvider.idTokenClaims = { sub: 'service-account-7' }
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedSubjects: ['service-account-7'] }))
    const { loginCookie, state, code } = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { code, state }, loginCookie)
    expect(response.status).toBe(302)
    expect(cookieNamed(response, 'apiscope_session')).toBeDefined()
  })

  it('denies an authenticated identity outside the policy with 403 and no session', async () => {
    identityProvider.idTokenClaims = { sub: 'user-2', email: 'eve@elsewhere.io', email_verified: true }
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'], allowedEmails: ['alice@example.com'] }))
    const { loginCookie, state, code } = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { code, state }, loginCookie)
    expect(response.status).toBe(403)
    expect(cookieNamed(response, 'apiscope_session')).toBeUndefined()
    expect(cookieNamed(response, 'apiscope_oidc')).toMatch(/Max-Age=0/)
  })

  it('denies an unverified email even when its domain is allowed', async () => {
    identityProvider.idTokenClaims = { sub: 'user-3', email: 'carol@example.com', email_verified: false }
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'] }))
    const { loginCookie, state, code } = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { code, state }, loginCookie)
    expect(response.status).toBe(403)
    expect(cookieNamed(response, 'apiscope_session')).toBeUndefined()
  })

  it('rejects a callback without the login cookie', async () => {
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'] }))
    const { state, code } = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { code, state }, null)
    expect(response.status).toBe(400)
    expect(cookieNamed(response, 'apiscope_session')).toBeUndefined()
    expect(identityProvider.lastCodeVerifier).toBeNull()
  })

  it('rejects a callback whose state belongs to another browser', async () => {
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'] }))
    const victimLogin = await beginLogin(baseUrl)
    const attackerLogin = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { code: attackerLogin.code, state: attackerLogin.state }, victimLogin.loginCookie)
    expect(response.status).toBe(400)
    expect(cookieNamed(response, 'apiscope_session')).toBeUndefined()
    expect(identityProvider.lastCodeVerifier).toBeNull()
  })

  it('rejects a forged login cookie', async () => {
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'] }))
    const { state, code } = await beginLogin(baseUrl)
    const forgedPayload = Buffer.from(JSON.stringify({ state, codeVerifier: 'attacker', nonce: 'attacker' })).toString('base64url')
    const forgedCookie = `eyJhbGciOiJub25lIn0.${forgedPayload}.`
    const response = await callback(baseUrl, { code, state }, forgedCookie)
    expect(response.status).toBe(400)
    expect(cookieNamed(response, 'apiscope_session')).toBeUndefined()
  })

  it('rejects an ID token whose nonce does not match the login', async () => {
    identityProvider.nonceOverride = 'replayed-nonce-from-another-login'
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'] }))
    const { loginCookie, state, code } = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { code, state }, loginCookie)
    expect(response.status).toBe(400)
    expect(cookieNamed(response, 'apiscope_session')).toBeUndefined()
  })

  it('answers 400 when the issuer reports an authorization error', async () => {
    const baseUrl = await serveAuthenticator(await oidcAuthenticator({ allowedDomains: ['example.com'] }))
    const { loginCookie, state } = await beginLogin(baseUrl)
    const response = await callback(baseUrl, { error: 'access_denied', state }, loginCookie)
    expect(response.status).toBe(400)
    expect(cookieNamed(response, 'apiscope_session')).toBeUndefined()
  })
})
