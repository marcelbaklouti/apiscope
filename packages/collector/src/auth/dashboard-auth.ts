import { createHmac } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { verify as verifyPassword } from 'argon2'
import { parseCookie, stringifySetCookie, type SetCookie } from 'cookie'
import * as openidClient from 'openid-client'
import { createInProcessSharedState, type SharedState } from '../live/shared-state'
import { createClientAddressResolver } from './client-address'
import { constantTimeEqual } from './constant-time'
import { createLoginThrottle } from './login-throttle'
import { createOidcLoginStateCodec } from './oidc-login-state'
import { createOidcAuthorizationPolicy, type OidcAuthorizationPolicyConfig } from './oidc-policy'
import { assertArgon2Hashes, createDecoyHashSelector } from './password-hash'
import { createSessionCodec, type SessionCodec, type VerifiedSession } from './session'
import { createTrustedProxyMatcher } from './trusted-proxies'
import { createConcurrencyGate, QueueFullError } from '../concurrency-gate'

export interface DashboardIdentity {
  subject: string
  displayName: string
}

export interface DashboardSession {
  identity: DashboardIdentity
  sessionId: string
  expiresAt: number
}

type RouteHandler = (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<void>

export interface DashboardAuthenticator {
  authenticate(request: IncomingMessage): Promise<DashboardIdentity | null>
  resolveSession?(request: IncomingMessage): Promise<DashboardSession | null>
  onSessionRevoked?(listener: (sessionId: string) => void): () => void
  routes: Map<string, RouteHandler>
  requiresLoginRedirect: boolean
  readonly mode: DashboardAuthConfig['mode']
}

export interface PasswordUser {
  username: string
  passwordHash: string
  displayName?: string
}

export type DashboardAuthConfig =
  | { mode: 'none' }
  | { mode: 'password'; sessionSecret: string; users: PasswordUser[] }
  | ({ mode: 'oidc'; sessionSecret: string; issuer: string; clientId: string; clientSecret: string; redirectUri: string } & OidcAuthorizationPolicyConfig)
  | { mode: 'proxy'; userHeader: string; nameHeader?: string; trustedProxies: readonly string[] }

export interface LoginThrottleSettings {
  bodyTimeoutMs?: number
  maxFailures?: number
  maxFailuresPerUsernameNetwork?: number
  windowMs?: number
  maxTrackedClients?: number
  maxConcurrentVerifications?: number
  maxQueuedVerifications?: number
}

export interface DashboardAuthenticatorOptions {
  oidcDiscovery?: openidClient.DiscoveryRequestOptions
  loginThrottle?: LoginThrottleSettings
  sharedState?: SharedState
  trustedProxies?: readonly string[]
}

const sessionCookieName = 'apiscope_session'
const sessionTtlSeconds = 60 * 60 * 12
const oidcLoginCookieName = 'apiscope_oidc'
const oidcLoginCookiePath = '/auth'
const oidcLoginTtlSeconds = 10 * 60
export const maxLoginBodyBytes = 8 * 1024
const defaultMaxFailures = 10
const usernameNetworkFailureFactor = 3
const countersPerClient = 3
const defaultFailureWindowMs = 15 * 60 * 1000
const defaultMaxConcurrentVerifications = 2
const defaultMaxQueuedVerifications = 32
const defaultLoginBodyTimeoutMs = 5000
const verificationQueueRetryAfterSeconds = 2

function headerValue(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name]
  if (value === undefined) return null
  return Array.isArray(value) ? (value[0] ?? null) : value
}

function readCookie(request: IncomingMessage, name: string): string | null {
  const cookieHeader = headerValue(request, 'cookie')
  if (cookieHeader === null) return null
  return parseCookie(cookieHeader)[name] ?? null
}

function appendSetCookie(response: ServerResponse, cookie: SetCookie): void {
  const existing = response.getHeader('set-cookie')
  const existingCookies = existing === undefined ? [] : Array.isArray(existing) ? existing : [String(existing)]
  response.setHeader('set-cookie', [...existingCookies, stringifySetCookie(cookie)])
}

function setSessionCookie(response: ServerResponse, token: string): void {
  appendSetCookie(response, { name: sessionCookieName, value: token, httpOnly: true, sameSite: 'lax', secure: true, path: '/', maxAge: sessionTtlSeconds })
}

function clearSessionCookie(response: ServerResponse): void {
  appendSetCookie(response, { name: sessionCookieName, value: '', httpOnly: true, sameSite: 'lax', secure: true, path: '/', maxAge: 0 })
}

function sendJsonResponse(response: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders })
  response.end(JSON.stringify(body))
}

function sendTextResponse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  response.end(message)
}

function isJsonContentType(request: IncomingMessage): boolean {
  const contentType = headerValue(request, 'content-type')
  if (contentType === null) return false
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase()
  return mediaType === 'application/json'
}

type BodyReadResult = { kind: 'complete'; body: Buffer } | { kind: 'too-large' } | { kind: 'too-slow' }

function readBodyWithinLimit(request: IncomingMessage, limitBytes: number, timeoutMs: number): Promise<BodyReadResult> {
  const declaredLength = Number(headerValue(request, 'content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > limitBytes) return Promise.resolve({ kind: 'too-large' })
  if (request.readableEnded) return Promise.resolve({ kind: 'complete', body: Buffer.alloc(0) })
  if (request.destroyed) return Promise.reject(new Error('the client disconnected before sending the full body'))
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let receivedBytes = 0
    const deadline = setTimeout(() => {
      stopListening()
      request.pause()
      resolve({ kind: 'too-slow' })
    }, timeoutMs)
    function stopListening(): void {
      clearTimeout(deadline)
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', onError)
      request.off('close', onClose)
    }
    function onData(chunk: Buffer): void {
      receivedBytes += chunk.length
      if (receivedBytes > limitBytes) {
        stopListening()
        request.pause()
        resolve({ kind: 'too-large' })
        return
      }
      chunks.push(chunk)
    }
    function onEnd(): void {
      stopListening()
      resolve({ kind: 'complete', body: Buffer.concat(chunks) })
    }
    function onError(error: Error): void {
      stopListening()
      reject(error)
    }
    function onClose(): void {
      stopListening()
      reject(new Error('the client disconnected before sending the full body'))
    }
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', onError)
    request.on('close', onClose)
  })
}

function parseJsonObject(body: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

interface SessionManager {
  authenticate(request: IncomingMessage): Promise<DashboardIdentity | null>
  resolveSession(request: IncomingMessage): Promise<DashboardSession | null>
  onSessionRevoked(listener: (sessionId: string) => void): () => void
  logout: RouteHandler
}

interface SessionStateOptions {
  sharedState: SharedState
  acceptIssuedSince: number
}

function sessionStateFor(sharedState: SharedState | undefined, createLocalState: () => SharedState): SessionStateOptions {
  if (sharedState !== undefined) return { sharedState, acceptIssuedSince: 0 }
  return { sharedState: createLocalState(), acceptIssuedSince: Math.floor(Date.now() / 1000) * 1000 }
}

function createSessionManager(codec: SessionCodec, state: SessionStateOptions, isStillAuthorized: (session: VerifiedSession) => boolean): SessionManager {
  const { sharedState, acceptIssuedSince } = state
  const revocationListeners = new Set<(sessionId: string) => void>()
  const revocationKey = (sessionId: string): string => `session:revoked:${sessionId}`

  async function verifiedSession(request: IncomingMessage): Promise<VerifiedSession | null> {
    const token = readCookie(request, sessionCookieName)
    if (token === null) return null
    const session = await codec.verify(token)
    if (session === null || session.issuedAt < acceptIssuedSince || !isStillAuthorized(session)) return null
    return (await sharedState.hasMarker(revocationKey(session.sessionId))) ? null : session
  }

  async function resolveSession(request: IncomingMessage): Promise<DashboardSession | null> {
    const session = await verifiedSession(request)
    if (session === null) return null
    const { subject, displayName, sessionId, expiresAt } = session
    return { identity: { subject, displayName }, sessionId, expiresAt }
  }

  return {
    resolveSession,
    async authenticate(request) {
      return (await resolveSession(request))?.identity ?? null
    },
    onSessionRevoked(listener) {
      revocationListeners.add(listener)
      return () => revocationListeners.delete(listener)
    },
    async logout(request, response) {
      const session = await verifiedSession(request)
      if (session !== null) {
        await sharedState.setMarker(revocationKey(session.sessionId), Math.max(1, session.expiresAt - Date.now()))
        for (const listener of revocationListeners) listener(session.sessionId)
      }
      clearSessionCookie(response)
      sendJsonResponse(response, 200, { ok: true })
    }
  }
}

function createProxyAuthenticator(config: Extract<DashboardAuthConfig, { mode: 'proxy' }>): DashboardAuthenticator {
  const trustedProxies = createTrustedProxyMatcher(config.trustedProxies)
  const userHeader = config.userHeader.toLowerCase()
  const nameHeader = config.nameHeader?.toLowerCase()
  return {
    async authenticate(request) {
      if (!trustedProxies.contains(request.socket?.remoteAddress)) return null
      const subject = headerValue(request, userHeader)?.trim() ?? ''
      if (subject === '') return null
      const displayName = nameHeader === undefined ? subject : (headerValue(request, nameHeader)?.trim() || subject)
      return { subject, displayName }
    },
    routes: new Map(),
    requiresLoginRedirect: false,
    mode: 'proxy'
  }
}

export function passwordCredentialVersion(sessionSecret: string, user: Pick<PasswordUser, 'username' | 'passwordHash'>): string {
  return createHmac('sha256', sessionSecret).update(`credential\n${user.username}\n${user.passwordHash}`, 'utf8').digest('base64url')
}

function createPasswordAuthenticator(
  config: Extract<DashboardAuthConfig, { mode: 'password' }>,
  options: DashboardAuthenticatorOptions
): DashboardAuthenticator {
  const codec = createSessionCodec(new TextEncoder().encode(config.sessionSecret))
  const passwordHashes = config.users.map((user) => user.passwordHash)
  assertArgon2Hashes(passwordHashes)
  const decoyHashFor = createDecoyHashSelector(passwordHashes, config.sessionSecret)
  const settings = options.loginThrottle ?? {}
  const sessionState = sessionStateFor(options.sharedState, () =>
    createInProcessSharedState(settings.maxTrackedClients === undefined ? {} : { maxCounters: settings.maxTrackedClients * countersPerClient })
  )
  const { sharedState } = sessionState
  const maxFailures = settings.maxFailures ?? defaultMaxFailures
  const throttle = createLoginThrottle({
    sharedState,
    maxFailures,
    maxFailuresPerUsernameNetwork: settings.maxFailuresPerUsernameNetwork ?? maxFailures * usernameNetworkFailureFactor,
    windowMs: settings.windowMs ?? defaultFailureWindowMs
  })
  const verificationGate = createConcurrencyGate({
    maxConcurrent: settings.maxConcurrentVerifications ?? defaultMaxConcurrentVerifications,
    maxQueued: settings.maxQueuedVerifications ?? defaultMaxQueuedVerifications
  })
  const trustedProxies = options.trustedProxies ?? []
  const clientAddressOf = createClientAddressResolver(trustedProxies)
  const usersByName = new Map(config.users.map((user) => [user.username, user]))
  const credentialVersions = new Map([...usersByName.values()].map((user) => [user.username, passwordCredentialVersion(config.sessionSecret, user)]))
  const sessions = createSessionManager(codec, sessionState, (session) => {
    const currentVersion = credentialVersions.get(session.subject)
    if (session.mode !== 'password' || currentVersion === undefined || session.credentialVersion === undefined) return false
    return constantTimeEqual(currentVersion, session.credentialVersion)
  })
  const routes = new Map<string, RouteHandler>()
  let proxyHintLogged = false

  function hintAtMissingTrustedProxies(request: IncomingMessage): void {
    if (proxyHintLogged || trustedProxies.length > 0 || request.headers['x-forwarded-for'] === undefined) return
    proxyHintLogged = true
    console.warn(
      'apiscope: a login arrived with an X-Forwarded-For header, but production.trustedProxies is not set; behind a reverse proxy every user shares one login throttle until the proxy addresses are listed there'
    )
  }

  function sendTooManyAttempts(response: ServerResponse, retryAfterSeconds: number): void {
    sendJsonResponse(response, 429, { error: 'too-many-attempts' }, { 'retry-after': String(retryAfterSeconds) })
  }

  routes.set('POST /auth/login', async (request, response) => {
    if (!isJsonContentType(request)) {
      sendJsonResponse(response, 415, { error: 'unsupported-media-type', expected: 'application/json' })
      return
    }
    hintAtMissingTrustedProxies(request)
    const admission = await throttle.admit(clientAddressOf(request))
    if (!admission.admitted) {
      sendTooManyAttempts(response, admission.retryAfterSeconds)
      return
    }
    const { attempt } = admission
    try {
      const bodyResult = await readBodyWithinLimit(request, maxLoginBodyBytes, settings.bodyTimeoutMs ?? defaultLoginBodyTimeoutMs)
      if (bodyResult.kind === 'too-slow') {
        sendJsonResponse(response, 408, { error: 'request-timeout' }, { connection: 'close' })
        return
      }
      if (bodyResult.kind === 'too-large') {
        sendJsonResponse(response, 413, { error: 'payload-too-large', limitBytes: maxLoginBodyBytes }, { connection: 'close' })
        return
      }
      const body = parseJsonObject(bodyResult.body)
      if (body === null) {
        sendJsonResponse(response, 400, { error: 'invalid-request' })
        return
      }
      const username = typeof body['username'] === 'string' ? body['username'] : ''
      const password = typeof body['password'] === 'string' ? body['password'] : ''
      const retryAfterSeconds = await attempt.claimUsername(username)
      if (retryAfterSeconds !== null) {
        sendTooManyAttempts(response, retryAfterSeconds)
        return
      }
      const user = usersByName.get(username)
      const hashToVerify = user?.passwordHash ?? decoyHashFor(username)
      const passwordMatches = await verificationGate.run(() => verifyPassword(hashToVerify, password).catch(() => false))
      if (user === undefined || !passwordMatches) {
        attempt.fail()
        sendJsonResponse(response, 401, { error: 'invalid-credentials' })
        return
      }
      await attempt.succeed()
      const token = await codec.issue(
        {
          subject: user.username,
          displayName: user.displayName ?? user.username,
          mode: 'password',
          credentialVersion: passwordCredentialVersion(config.sessionSecret, user)
        },
        sessionTtlSeconds
      )
      setSessionCookie(response, token)
      sendJsonResponse(response, 200, { ok: true })
    } catch (error) {
      if (!(error instanceof QueueFullError)) throw error
      sendJsonResponse(response, 503, { error: 'login-busy' }, { 'retry-after': String(verificationQueueRetryAfterSeconds) })
    } finally {
      await attempt.release()
    }
  })
  routes.set('POST /auth/logout', sessions.logout)

  return { ...sessionMethods(sessions), routes, requiresLoginRedirect: true, mode: 'password' }
}

function sessionMethods(sessions: SessionManager): Required<Pick<DashboardAuthenticator, 'authenticate' | 'resolveSession' | 'onSessionRevoked'>> {
  return { authenticate: sessions.authenticate, resolveSession: sessions.resolveSession, onSessionRevoked: sessions.onSessionRevoked }
}

function displayNameFromClaims(claims: openidClient.IDToken, subject: string): string {
  if (typeof claims['name'] === 'string' && claims['name'].trim() !== '') return claims['name']
  if (typeof claims['email'] === 'string' && claims['email'].trim() !== '') return claims['email']
  return subject
}

async function createOidcAuthenticator(
  config: Extract<DashboardAuthConfig, { mode: 'oidc' }>,
  options: DashboardAuthenticatorOptions
): Promise<DashboardAuthenticator> {
  const sessionSecret = new TextEncoder().encode(config.sessionSecret)
  const codec = createSessionCodec(sessionSecret)
  const policy = createOidcAuthorizationPolicy(config)
  const sessions = createSessionManager(codec, sessionStateFor(options.sharedState, () => createInProcessSharedState()), (session) => {
    if (session.mode !== 'oidc') return false
    return policy.admits({ sub: session.subject, email: session.verifiedEmail, email_verified: session.verifiedEmail !== undefined })
  })
  const loginStateCodec = createOidcLoginStateCodec(sessionSecret)
  const redirectUrl = new URL(config.redirectUri)
  const loginCookieSecure = redirectUrl.protocol === 'https:'
  const oidcConfig = await openidClient.discovery(new URL(config.issuer), config.clientId, config.clientSecret, undefined, options.oidcDiscovery)
  const routes = new Map<string, RouteHandler>()

  function setLoginStateCookie(response: ServerResponse, value: string, maxAge: number): void {
    appendSetCookie(response, { name: oidcLoginCookieName, value, httpOnly: true, sameSite: 'lax', secure: loginCookieSecure, path: oidcLoginCookiePath, maxAge })
  }

  routes.set('GET /auth/login', async (request, response) => {
    const codeVerifier = openidClient.randomPKCECodeVerifier()
    const state = openidClient.randomState()
    const nonce = openidClient.randomNonce()
    const codeChallenge = await openidClient.calculatePKCECodeChallenge(codeVerifier)
    const sealedLoginState = await loginStateCodec.seal({ state, codeVerifier, nonce }, oidcLoginTtlSeconds)
    const authorizationUrl = openidClient.buildAuthorizationUrl(oidcConfig, {
      redirect_uri: config.redirectUri,
      scope: 'openid profile email',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
      nonce
    })
    setLoginStateCookie(response, sealedLoginState, oidcLoginTtlSeconds)
    response.writeHead(302, { location: authorizationUrl.href, 'cache-control': 'no-store' })
    response.end()
  })

  routes.set('GET /auth/callback', async (request, response, url) => {
    setLoginStateCookie(response, '', 0)
    const sealedLoginState = readCookie(request, oidcLoginCookieName)
    const loginState = sealedLoginState === null ? null : await loginStateCodec.open(sealedLoginState)
    const returnedState = url.searchParams.get('state')
    if (loginState === null || returnedState === null || !constantTimeEqual(loginState.state, returnedState)) {
      sendTextResponse(response, 400, 'invalid or expired login state; start the login again')
      return
    }
    const callbackUrl = new URL(config.redirectUri)
    callbackUrl.search = url.search
    let claims: openidClient.IDToken | undefined
    try {
      const tokens = await openidClient.authorizationCodeGrant(oidcConfig, callbackUrl, {
        pkceCodeVerifier: loginState.codeVerifier,
        expectedState: loginState.state,
        expectedNonce: loginState.nonce,
        idTokenExpected: true
      })
      claims = tokens.claims()
    } catch {
      sendTextResponse(response, 400, 'login failed; start the login again')
      return
    }
    if (claims === undefined || typeof claims.sub !== 'string' || claims.sub === '') {
      sendTextResponse(response, 400, 'login failed; the issuer returned no subject')
      return
    }
    if (!policy.admits(claims)) {
      sendTextResponse(response, 403, 'access denied; this account is not allowed to use this dashboard')
      return
    }
    const verifiedEmail = claims['email_verified'] === true && typeof claims['email'] === 'string' ? claims['email'] : null
    const token = await codec.issue(
      {
        subject: claims.sub,
        displayName: displayNameFromClaims(claims, claims.sub),
        mode: 'oidc',
        ...(verifiedEmail === null ? {} : { verifiedEmail })
      },
      sessionTtlSeconds
    )
    setSessionCookie(response, token)
    response.writeHead(302, { location: '/', 'cache-control': 'no-store' })
    response.end()
  })

  routes.set('POST /auth/logout', sessions.logout)

  return { ...sessionMethods(sessions), routes, requiresLoginRedirect: true, mode: 'oidc' }
}

export async function createDashboardAuthenticator(
  config: DashboardAuthConfig,
  options: DashboardAuthenticatorOptions = {}
): Promise<DashboardAuthenticator> {
  if (config.mode === 'none') {
    return {
      async authenticate() {
        return { subject: 'anonymous', displayName: 'anonymous' }
      },
      routes: new Map(),
      requiresLoginRedirect: false,
      mode: 'none'
    }
  }
  if (config.mode === 'proxy') return createProxyAuthenticator(config)
  if (config.mode === 'password') return createPasswordAuthenticator(config, options)
  return createOidcAuthenticator(config, options)
}
