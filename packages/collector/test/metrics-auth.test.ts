import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDashboardAuthenticator, passwordCredentialVersion } from '../src/auth/dashboard-auth'
import { createSessionCodec } from '../src/auth/session'
import { createTokenIngestAuthenticator } from '../src/auth/ingest-auth'
import { createCollector, type Collector } from '../src/index'

const sessionSecret = 'metrics-guard-test-secret-value-abcdefgh'
const metricsToken = 'scrape-token-0123456789abcdef'
const passwordHash = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$RdescudvJCsgt3ub+b7dWRWJTmaaJObG0RdescudvJA'
const user = { username: 'u', passwordHash }

let collector: Collector | undefined

afterEach(async () => {
  await collector?.close()
  collector = undefined
  vi.restoreAllMocks()
})

async function metricsStatus(headers: Record<string, string> = {}, port: number): Promise<number> {
  return (await fetch(`http://127.0.0.1:${port}/metrics`, { headers, redirect: 'manual' })).status
}

async function startWithPasswordAuth(token?: string): Promise<number> {
  const dashboardAuth = await createDashboardAuthenticator({ mode: 'password', sessionSecret, users: [user] })
  collector = createCollector({ dbPath: ':memory:', port: 0, dashboardAuth, ...(token === undefined ? {} : { metricsToken: token }) })
  return (await collector.listen()).port
}

describe('GET /metrics authorization', () => {
  it('stays open in dev mode', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const { port } = await collector.listen()
    expect(await metricsStatus({}, port)).toBe(200)
  })

  it('answers 401 without credentials when dashboard auth is enabled', async () => {
    const port = await startWithPasswordAuth()
    expect(await metricsStatus({}, port)).toBe(401)
    expect(await metricsStatus({ authorization: `Bearer ${metricsToken}` }, port)).toBe(401)
  })

  it('accepts a dashboard session', async () => {
    const port = await startWithPasswordAuth()
    const codec = createSessionCodec(new TextEncoder().encode(sessionSecret))
    const token = await codec.issue({ subject: 'u', displayName: 'U', mode: 'password', credentialVersion: passwordCredentialVersion(sessionSecret, user) }, 60)
    expect(await metricsStatus({ cookie: `apiscope_session=${token}` }, port)).toBe(200)
  })

  it('accepts the metrics token and nothing close to it', async () => {
    const port = await startWithPasswordAuth(metricsToken)
    expect(await metricsStatus({ authorization: `Bearer ${metricsToken}` }, port)).toBe(200)
    expect(await metricsStatus({ authorization: `Bearer ${metricsToken}x` }, port)).toBe(401)
    expect(await metricsStatus({ authorization: metricsToken }, port)).toBe(401)
  })

  it('refuses to start with an empty or short token', () => {
    expect(() => createCollector({ dbPath: ':memory:', port: 0, metricsToken: '' })).toThrow(/production\.metricsToken/)
    expect(() => createCollector({ dbPath: ':memory:', port: 0, metricsToken: 'short' })).toThrow(/at least 16/)
  })
})

describe('plaintext transport warning', () => {
  function warningsFor(options: Partial<Parameters<typeof createCollector>[0]>): string[] {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    createCollector({ dbPath: ':memory:', port: 0, allowInsecure: true, ingestAuth: createTokenIngestAuthenticator([{ appName: 'web', token: 'token' }]), ...options })
    return warn.mock.calls.map(([message]) => String(message))
  }

  it('warns once when tokens cross a public bind without TLS', () => {
    const warnings = warningsFor({ host: '0.0.0.0' })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/ingest tokens.*production\.tls.*tlsTerminatedUpstream/)
  })

  it('stays quiet on loopback or when TLS is terminated upstream', () => {
    expect(warningsFor({ host: '127.0.0.1' })).toEqual([])
    expect(warningsFor({ host: '0.0.0.0', tlsTerminatedUpstream: true })).toEqual([])
  })
})
