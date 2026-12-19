import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config'

function writeDashboardAuthConfig(dashboardAuth: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), 'apiscope-auth-config-'))
  const configPath = join(directory, 'apiscope.config.ts')
  writeFileSync(configPath, `export default { production: { dashboardAuth: ${JSON.stringify(dashboardAuth)} } }`)
  return configPath
}

const oidcBase = {
  mode: 'oidc',
  sessionSecret: 'env:APISCOPE_SESSION_SECRET',
  issuer: 'https://login.example.com',
  clientId: 'apiscope',
  clientSecret: 'env:APISCOPE_OIDC_CLIENT_SECRET',
  redirectUri: 'https://apiscope.example.com/auth/callback'
}

describe('dashboardAuth oidc', () => {
  it('requires at least one authorization allow-list', async () => {
    await expect(loadConfig(writeDashboardAuthConfig(oidcBase))).rejects.toThrow(
      /production\.dashboardAuth\.allowedEmails: .*allowedEmails, allowedDomains or allowedSubjects/
    )
    await expect(
      loadConfig(writeDashboardAuthConfig({ ...oidcBase, allowedEmails: [], allowedDomains: [], allowedSubjects: [] }))
    ).rejects.toThrow(/production\.dashboardAuth\.allowedEmails/)
  })

  it('accepts each kind of allow-list', async () => {
    const byDomain = await loadConfig(writeDashboardAuthConfig({ ...oidcBase, allowedDomains: ['example.com'] }))
    expect(byDomain.production?.dashboardAuth).toMatchObject({ mode: 'oidc', allowedDomains: ['example.com'] })
    const byEmail = await loadConfig(writeDashboardAuthConfig({ ...oidcBase, allowedEmails: ['alice@example.com'] }))
    expect(byEmail.production?.dashboardAuth).toMatchObject({ allowedEmails: ['alice@example.com'] })
    const bySubject = await loadConfig(writeDashboardAuthConfig({ ...oidcBase, allowedSubjects: ['00u1abcd'] }))
    expect(bySubject.production?.dashboardAuth).toMatchObject({ allowedSubjects: ['00u1abcd'] })
  })

  it('reports malformed allow-list entries at their exact path', async () => {
    await expect(loadConfig(writeDashboardAuthConfig({ ...oidcBase, allowedEmails: ['alice'] }))).rejects.toThrow(
      /production\.dashboardAuth\.allowedEmails\[0\]/
    )
    await expect(
      loadConfig(writeDashboardAuthConfig({ ...oidcBase, allowedDomains: ['example.com', 'https://example.org'] }))
    ).rejects.toThrow(/production\.dashboardAuth\.allowedDomains\[1\]/)
    await expect(loadConfig(writeDashboardAuthConfig({ ...oidcBase, allowedSubjects: [''] }))).rejects.toThrow(
      /production\.dashboardAuth\.allowedSubjects\[0\]/
    )
  })
})

describe('dashboardAuth proxy', () => {
  const proxyBase = { mode: 'proxy', userHeader: 'x-forwarded-user' }

  it('requires trustedProxies', async () => {
    await expect(loadConfig(writeDashboardAuthConfig(proxyBase))).rejects.toThrow(/production\.dashboardAuth\.trustedProxies/)
    await expect(loadConfig(writeDashboardAuthConfig({ ...proxyBase, trustedProxies: [] }))).rejects.toThrow(
      /production\.dashboardAuth\.trustedProxies/
    )
  })

  it('accepts IPv4 and IPv6 addresses and CIDR ranges', async () => {
    const config = await loadConfig(
      writeDashboardAuthConfig({ ...proxyBase, trustedProxies: ['10.0.0.1', '10.0.0.0/8', '::1', 'fd00::/8', '::ffff:10.0.0.1'] })
    )
    expect(config.production?.dashboardAuth).toMatchObject({ trustedProxies: ['10.0.0.1', '10.0.0.0/8', '::1', 'fd00::/8', '::ffff:10.0.0.1'] })
  })

  it.each(['proxy.internal', '10.0.0.0/33', 'fd00::/129', '10.0.0.0/8/1', '300.0.0.1', '10.0.0.0/x'])(
    'reports the malformed entry %s at its exact path',
    async (entry) => {
      await expect(loadConfig(writeDashboardAuthConfig({ ...proxyBase, trustedProxies: ['127.0.0.1', entry] }))).rejects.toThrow(
        /production\.dashboardAuth\.trustedProxies\[1\]: .*IP address or CIDR/
      )
    }
  )
})

describe('dashboardAuth sessionSecret', () => {
  const passwordBase = { mode: 'password', users: [{ username: 'admin', passwordHash: 'env:APISCOPE_DASHBOARD_PASSWORD_HASH' }] }

  it('accepts env: and file: references, which are checked at startup', async () => {
    await expect(loadConfig(writeDashboardAuthConfig({ ...passwordBase, sessionSecret: 'env:APISCOPE_SESSION_SECRET' }))).resolves.toBeDefined()
    await expect(loadConfig(writeDashboardAuthConfig({ ...passwordBase, sessionSecret: 'file:/run/secrets/session' }))).resolves.toBeDefined()
  })

  it('accepts a strong literal secret', async () => {
    await expect(
      loadConfig(writeDashboardAuthConfig({ ...passwordBase, sessionSecret: '3f9a6c1e8b2d7f4a0c5e9b1d6a3f8c2e7b4d0a9f' }))
    ).resolves.toBeDefined()
  })

  it('rejects a short literal secret', async () => {
    await expect(loadConfig(writeDashboardAuthConfig({ ...passwordBase, sessionSecret: 'too-short' }))).rejects.toThrow(
      /production\.dashboardAuth\.sessionSecret: .*32 bytes/
    )
  })

  it('rejects placeholder literal secrets', async () => {
    await expect(
      loadConfig(writeDashboardAuthConfig({ ...passwordBase, sessionSecret: 'change-me-to-a-long-random-string' }))
    ).rejects.toThrow(/production\.dashboardAuth\.sessionSecret: .*placeholder/)
    await expect(
      loadConfig(writeDashboardAuthConfig({ ...oidcBase, allowedDomains: ['example.com'], sessionSecret: 'changeme' }))
    ).rejects.toThrow(/production\.dashboardAuth\.sessionSecret/)
  })

  it('rejects an empty env: reference', async () => {
    await expect(loadConfig(writeDashboardAuthConfig({ ...passwordBase, sessionSecret: 'env:' }))).rejects.toThrow(
      /production\.dashboardAuth\.sessionSecret/
    )
  })
})
