import { randomUUID } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'

export interface SessionClaims {
  subject: string
  displayName: string
  mode: 'password' | 'oidc'
  credentialVersion?: string
  verifiedEmail?: string
}

export interface VerifiedSession extends SessionClaims {
  sessionId: string
  issuedAt: number
  expiresAt: number
}

export interface SessionCodec {
  issue(claims: SessionClaims, ttlSeconds: number): Promise<string>
  verify(token: string): Promise<VerifiedSession | null>
}

export const sessionIssuer = 'apiscope'
export const sessionAudience = 'apiscope-dashboard'
export const sessionAlgorithm = 'HS256'
export const minimumSessionSecretBytes = 32

const minimumDistinctCharacters = 8
const secretGenerationHint = 'generate one with `openssl rand -hex 32` and pass it through an env: or file: reference'

const knownPlaceholderSecrets = new Set([
  'change-me-to-a-long-random-string',
  'changeme',
  'change-me',
  'change_me',
  'secret',
  'password',
  'replace-me',
  'replaceme',
  'your-secret',
  'your-session-secret',
  'session-secret',
  'placeholder'
])

const placeholderFragments = ['change-me', 'changeme', 'change_me', 'replace-me', 'replaceme', 'replace_me', 'placeholder']

export class WeakSessionSecretError extends Error {
  override name = 'WeakSessionSecretError'
}

function looksLikePlaceholder(secret: string): boolean {
  const normalized = secret.trim().toLowerCase()
  if (knownPlaceholderSecrets.has(normalized)) return true
  return placeholderFragments.some((fragment) => normalized.includes(fragment))
}

export function assertStrongSessionSecret(secret: string): void {
  if (looksLikePlaceholder(secret)) {
    throw new WeakSessionSecretError(`apiscope: the dashboard session secret is a known placeholder value; ${secretGenerationHint}`)
  }
  const byteLength = Buffer.byteLength(secret, 'utf8')
  if (byteLength < minimumSessionSecretBytes) {
    throw new WeakSessionSecretError(
      `apiscope: the dashboard session secret is ${byteLength} bytes long but must be at least ${minimumSessionSecretBytes} bytes; ${secretGenerationHint}`
    )
  }
  if (new Set(secret).size < minimumDistinctCharacters) {
    throw new WeakSessionSecretError(`apiscope: the dashboard session secret does not look random; ${secretGenerationHint}`)
  }
}

export function createSessionCodec(secret: Uint8Array): SessionCodec {
  assertStrongSessionSecret(new TextDecoder().decode(secret))
  return {
    async issue(claims, ttlSeconds) {
      const { subject, ...privateClaims } = claims
      return new SignJWT({ ...privateClaims })
        .setProtectedHeader({ alg: sessionAlgorithm })
        .setJti(randomUUID())
        .setSubject(subject)
        .setIssuer(sessionIssuer)
        .setAudience(sessionAudience)
        .setIssuedAt()
        .setExpirationTime(`${ttlSeconds}s`)
        .sign(secret)
    },
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, secret, {
          algorithms: [sessionAlgorithm],
          issuer: sessionIssuer,
          audience: sessionAudience,
          requiredClaims: ['sub', 'exp', 'iat', 'jti']
        })
        const { sub, jti, exp, iat, displayName, mode, credentialVersion, verifiedEmail } = payload
        if (typeof sub !== 'string' || typeof jti !== 'string' || typeof exp !== 'number' || typeof iat !== 'number' || typeof displayName !== 'string') return null
        if (mode !== 'password' && mode !== 'oidc') return null
        return {
          subject: sub,
          displayName,
          mode,
          sessionId: jti,
          issuedAt: iat * 1000,
          expiresAt: exp * 1000,
          ...(typeof credentialVersion === 'string' ? { credentialVersion } : {}),
          ...(typeof verifiedEmail === 'string' ? { verifiedEmail } : {})
        }
      } catch {
        return null
      }
    }
  }
}
