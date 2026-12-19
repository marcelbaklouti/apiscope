import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { hash as hashPassword, verify as verifyPassword } from 'argon2'
import { parseCookie, stringifySetCookie, type SetCookie } from 'cookie'
import * as openidClient from 'openid-client'
import { constantTimeEqual } from './constant-time'
import { clientKeyForAddress, createLoginThrottle } from './login-throttle'
import { createOidcLoginStateCodec } from './oidc-login-state'
import { createOidcAuthorizationPolicy, type OidcAuthorizationPolicyConfig } from './oidc-policy'
import { createSessionCodec, type SessionCodec } from './session'
import { createTrustedProxyMatcher } from './trusted-proxies'

export interface DashboardIdentity {
  subject: string
  displayName: string
}

type RouteHandler = (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<void>

export interface DashboardAuthenticator {
  authenticate(request: IncomingMessage): Promise<DashboardIdentity | null>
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
  maxFailures?: number
  windowMs?: number
  maxTrackedClients?: number
}

export interface DashboardAuthenticatorOptions {
  oidcDiscovery?: openidClient.DiscoveryRequestOptions
  loginThrottle?: LoginThrottleSettings
}

const sessionCookieName = 'apiscope_session'
const sessionTtlSeconds = 60 * 60 * 12
const oidcLoginCookieName = 'apiscope_oidc'
const oidcLoginCookiePath = '/auth'
const oidcLoginTtlSeconds = 10 * 60
export const maxLoginBodyBytes = 8 * 1024
const defaultLoginThrottle = { maxFailures: 10, windowMs: 15 * 60 * 1000, maxTrackedClients: 10_000 }

let dummyPasswordHash: Promise<string> | undefined

function dummyPasswordHashOnce(): Promise<string> {
  dummyPasswordHash ??= hashPassword(randomBytes(32).toString('base64url')).catch((error: unknown) => {
    dummyPasswordHash = undefined
    throw error
  })
  return dummyPasswordHash
}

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

type BodyReadResult = { kind: 'complete'; body: Buffer } | { kind: 'too-large' }

function readBodyWithinLimit(request: IncomingMessage, limitBytes: number): Promise<BodyReadResult> {
  const declaredLength = Number(headerValue(request, 'content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > limitBytes) return Promise.resolve({ kind: 'too-large' })
  if (request.readableEnded) return Promise.resolve({ kind: 'complete', body: Buffer.alloc(0) })
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let receivedBytes = 0
    function stopListening(): void {
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', onError)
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
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', onError)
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

function sessionAuthenticate(codec: SessionCodec): (request: IncomingMessage) => Promise<DashboardIdentity | null> {
  return async (request) => {
    const token = readCookie(request, sessionCookieName)
    if (token === null) return null
    return codec.verify(token)
  }
}

function createLogoutRoute(): RouteHandler {
  return async (request, response) => {
    clearSessionCookie(response)
    sendJsonResponse(response, 200, { ok: true })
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

function createPasswordAuthenticator(
  config: Extract<DashboardAuthConfig, { mode: 'password' }>,
  options: DashboardAuthenticatorOptions
): DashboardAuthenticator {
  const codec = createSessionCodec(new TextEncoder().encode(config.sessionSecret))
  const throttle = createLoginThrottle({ ...defaultLoginThrottle, ...options.loginThrottle })
  const usersByName = new Map(config.users.map((user) => [user.username, user]))
  const routes = new Map<string, RouteHandler>()

  routes.set('POST /auth/login', async (request, response) => {
    const clientKey = clientKeyForAddress(request.socket.remoteAddress)
    const retryAfterSeconds = throttle.retryAfterSeconds(clientKey)
    if (retryAfterSeconds !== null) {
      sendJsonResponse(response, 429, { error: 'too-many-attempts' }, { 'retry-after': String(retryAfterSeconds) })
      return
    }
    if (!isJsonContentType(request)) {
      sendJsonResponse(response, 415, { error: 'unsupported-media-type', expected: 'application/json' })
      return
    }
    const bodyResult = await readBodyWithinLimit(request, maxLoginBodyBytes)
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
    const user = usersByName.get(username)
    const hashToVerify = user?.passwordHash ?? (await dummyPasswordHashOnce())
    const passwordMatches = await verifyPassword(hashToVerify, password).catch(() => false)
    if (user === undefined || !passwordMatches) {
      throttle.recordFailure(clientKey)
      sendJsonResponse(response, 401, { error: 'invalid-credentials' })
      return
    }
    throttle.reset(clientKey)
    const token = await codec.issue({ subject: user.username, displayName: user.displayName ?? user.username }, sessionTtlSeconds)
    setSessionCookie(response, token)
    sendJsonResponse(response, 200, { ok: true })
  })
  routes.set('POST /auth/logout', createLogoutRoute())

  return { authenticate: sessionAuthenticate(codec), routes, requiresLoginRedirect: true, mode: 'password' }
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
    const token = await codec.issue({ subject: claims.sub, displayName: displayNameFromClaims(claims, claims.sub) }, sessionTtlSeconds)
    setSessionCookie(response, token)
    response.writeHead(302, { location: '/', 'cache-control': 'no-store' })
    response.end()
  })

  routes.set('POST /auth/logout', createLogoutRoute())

  return { authenticate: sessionAuthenticate(codec), routes, requiresLoginRedirect: true, mode: 'oidc' }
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
