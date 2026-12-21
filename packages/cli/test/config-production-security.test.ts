import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config'

function writeProductionConfig(production: unknown): string {
  const configPath = join(mkdtempSync(join(tmpdir(), 'apiscope-production-config-')), 'apiscope.config.ts')
  writeFileSync(configPath, `export default { production: ${JSON.stringify(production)} }`)
  return configPath
}

describe('production security options', () => {
  it('keeps trustedProxies, metricsToken, tlsTerminatedUpstream and the live transport secret', async () => {
    const production = {
      trustedProxies: ['10.0.0.0/8', '::1'],
      metricsToken: 'env:APISCOPE_METRICS_TOKEN',
      tlsTerminatedUpstream: true,
      liveTransport: { mode: 'valkey', url: 'env:APISCOPE_VALKEY_URL', secret: 'file:/run/secrets/live' }
    }
    expect((await loadConfig(writeProductionConfig(production))).production).toEqual(production)
  })

  it.each([
    [{ trustedProxies: ['10.0.0.1', 'ingress.internal'] }, /production\.trustedProxies\[1\]: .*IP address or CIDR/],
    [{ metricsToken: '' }, /production\.metricsToken/],
    [{ tlsTerminatedUpstream: 'yes' }, /production\.tlsTerminatedUpstream/],
    [{ liveTransport: { mode: 'valkey', url: 'valkey://cache', secret: '' } }, /production\.liveTransport\.secret/]
  ])('names the exact path of a malformed option %#', async (production, expected) => {
    await expect(loadConfig(writeProductionConfig(production))).rejects.toThrow(expected)
  })
})
