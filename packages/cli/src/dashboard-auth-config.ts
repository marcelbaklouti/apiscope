import { isIP, isIPv4 } from 'node:net'
import { z } from 'zod'

const minimumSessionSecretBytes = 32
const minimumDistinctCharacters = 8
const secretGenerationHint = 'generate one with `openssl rand -hex 32` and reference it as env:NAME or file:/path'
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
const emailPattern = /^[^@\s]+@[^@\s]+$/
const domainPattern = /^@?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i
const decimalDigitsPattern = /^\d{1,3}$/
const ipv4MappedPrefix = '::ffff:'

function literalSessionSecretProblem(secret: string): string | null {
  const normalized = secret.trim().toLowerCase()
  if (knownPlaceholderSecrets.has(normalized) || placeholderFragments.some((fragment) => normalized.includes(fragment))) {
    return `is a known placeholder value; ${secretGenerationHint}`
  }
  if (Buffer.byteLength(secret, 'utf8') < minimumSessionSecretBytes) {
    return `must be at least ${minimumSessionSecretBytes} bytes long; ${secretGenerationHint}`
  }
  if (new Set(secret).size < minimumDistinctCharacters) return `does not look random; ${secretGenerationHint}`
  return null
}

const sessionSecretSchema = z.string().superRefine((secret, context) => {
  if (secret.startsWith('env:') || secret.startsWith('file:')) {
    const reference = secret.slice(secret.indexOf(':') + 1)
    if (reference.trim() === '') context.addIssue({ code: 'custom', message: 'env: and file: references must name a variable or a path' })
    return
  }
  const problem = literalSessionSecretProblem(secret)
  if (problem !== null) context.addIssue({ code: 'custom', message: problem })
})

export function isValidTrustedProxyEntry(entry: string): boolean {
  const segments = entry.trim().split('/')
  if (segments.length > 2) return false
  const [rawAddress, rawPrefixLength] = segments
  if (rawAddress === undefined) return false
  const embeddedIpv4 = rawAddress.toLowerCase().startsWith(ipv4MappedPrefix) ? rawAddress.slice(ipv4MappedPrefix.length) : null
  const address = rawPrefixLength === undefined && embeddedIpv4 !== null && isIPv4(embeddedIpv4) ? embeddedIpv4 : rawAddress
  const version = isIP(address)
  if (version === 0) return false
  if (rawPrefixLength === undefined) return true
  if (!decimalDigitsPattern.test(rawPrefixLength)) return false
  return Number(rawPrefixLength) <= (version === 4 ? 32 : 128)
}

const allowedEmailSchema = z.string().trim().regex(emailPattern, 'must be an email address such as alice@example.com')
const allowedDomainSchema = z.string().trim().regex(domainPattern, 'must be a domain name such as example.com')
const allowedSubjectSchema = z.string().min(1, 'must not be empty')
export const trustedProxySchema = z
  .string()
  .refine(isValidTrustedProxyEntry, 'must be an IP address or CIDR range such as 10.0.0.0/8 or fd00::/8 (IPv4 or IPv6)')

const oidcDashboardAuthSchema = z
  .object({
    mode: z.literal('oidc'),
    sessionSecret: sessionSecretSchema,
    issuer: z.string(),
    clientId: z.string(),
    clientSecret: z.string(),
    redirectUri: z.string(),
    allowedEmails: z.array(allowedEmailSchema).optional(),
    allowedDomains: z.array(allowedDomainSchema).optional(),
    allowedSubjects: z.array(allowedSubjectSchema).optional()
  })
  .superRefine((oidc, context) => {
    const policySize = (oidc.allowedEmails?.length ?? 0) + (oidc.allowedDomains?.length ?? 0) + (oidc.allowedSubjects?.length ?? 0)
    if (policySize === 0) {
      context.addIssue({
        code: 'custom',
        path: ['allowedEmails'],
        message:
          'oidc requires an authorization policy: set at least one of allowedEmails, allowedDomains or allowedSubjects, otherwise every account the issuer knows could sign in'
      })
    }
  })

export const dashboardAuthSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }),
  z.object({
    mode: z.literal('password'),
    sessionSecret: sessionSecretSchema,
    users: z.array(z.object({ username: z.string(), passwordHash: z.string(), displayName: z.string().optional() }))
  }),
  oidcDashboardAuthSchema,
  z.object({
    mode: z.literal('proxy'),
    userHeader: z.string().min(1),
    nameHeader: z.string().min(1).optional(),
    trustedProxies: z.array(trustedProxySchema).min(1, 'list the IP addresses or CIDR ranges of the reverse proxies allowed to set the identity header')
  })
])

export type DashboardAuthProductionConfig =
  | { mode: 'none' }
  | { mode: 'password'; sessionSecret: string; users: Array<{ username: string; passwordHash: string; displayName?: string }> }
  | {
      mode: 'oidc'
      sessionSecret: string
      issuer: string
      clientId: string
      clientSecret: string
      redirectUri: string
      allowedEmails?: string[]
      allowedDomains?: string[]
      allowedSubjects?: string[]
    }
  | { mode: 'proxy'; userHeader: string; nameHeader?: string; trustedProxies: string[] }
