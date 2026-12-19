export interface OidcAuthorizationPolicyConfig {
  allowedEmails?: readonly string[]
  allowedDomains?: readonly string[]
  allowedSubjects?: readonly string[]
}

export interface OidcIdentityClaims {
  sub?: unknown
  email?: unknown
  email_verified?: unknown
}

export interface OidcAuthorizationPolicy {
  admits(claims: OidcIdentityClaims): boolean
}

export class InvalidOidcPolicyError extends Error {
  override name = 'InvalidOidcPolicyError'
}

const emailPattern = /^[^@\s]+@[^@\s]+$/
const domainPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/

function normalizeEmails(entries: readonly string[]): Set<string> {
  const normalized = new Set<string>()
  for (const [index, entry] of entries.entries()) {
    const candidate = entry.trim().toLowerCase()
    if (!emailPattern.test(candidate)) {
      throw new InvalidOidcPolicyError(`apiscope: oidc allowedEmails[${index}] is not an email address`)
    }
    normalized.add(candidate)
  }
  return normalized
}

function normalizeDomains(entries: readonly string[]): Set<string> {
  const normalized = new Set<string>()
  for (const [index, entry] of entries.entries()) {
    const trimmed = entry.trim().toLowerCase()
    const candidate = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
    if (!domainPattern.test(candidate)) {
      throw new InvalidOidcPolicyError(`apiscope: oidc allowedDomains[${index}] is not a domain name such as example.com`)
    }
    normalized.add(candidate)
  }
  return normalized
}

function normalizeSubjects(entries: readonly string[]): Set<string> {
  const normalized = new Set<string>()
  for (const [index, entry] of entries.entries()) {
    if (entry.length === 0) {
      throw new InvalidOidcPolicyError(`apiscope: oidc allowedSubjects[${index}] must not be empty`)
    }
    normalized.add(entry)
  }
  return normalized
}

function verifiedEmailOf(claims: OidcIdentityClaims): string | null {
  if (claims.email_verified !== true) return null
  if (typeof claims.email !== 'string') return null
  const email = claims.email.trim().toLowerCase()
  return emailPattern.test(email) ? email : null
}

export function createOidcAuthorizationPolicy(config: OidcAuthorizationPolicyConfig): OidcAuthorizationPolicy {
  const allowedEmails = normalizeEmails(config.allowedEmails ?? [])
  const allowedDomains = normalizeDomains(config.allowedDomains ?? [])
  const allowedSubjects = normalizeSubjects(config.allowedSubjects ?? [])
  if (allowedEmails.size === 0 && allowedDomains.size === 0 && allowedSubjects.size === 0) {
    throw new InvalidOidcPolicyError(
      'apiscope: oidc dashboard auth requires an authorization policy; set at least one of allowedEmails, allowedDomains or allowedSubjects so that not every account the issuer knows can sign in'
    )
  }
  return {
    admits(claims) {
      if (typeof claims.sub !== 'string' || claims.sub.length === 0) return false
      if (allowedSubjects.has(claims.sub)) return true
      const email = verifiedEmailOf(claims)
      if (email === null) return false
      if (allowedEmails.has(email)) return true
      const domain = email.slice(email.lastIndexOf('@') + 1)
      return allowedDomains.has(domain)
    }
  }
}
