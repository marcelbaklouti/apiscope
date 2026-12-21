import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config'

const composeDirectory = fileURLToPath(new URL('../../../deploy/compose', import.meta.url))
const chartDirectory = fileURLToPath(new URL('../../../deploy/helm/apiscope', import.meta.url))
const helmAvailable = spawnSync('helm', ['version']).status === 0
const composeAvailable = spawnSync('docker', ['compose', 'version']).status === 0
const longSecret = '0123456789abcdef0123456789abcdef'

function temporaryFile(name: string, content: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'apiscope-deploy-')), name)
  writeFileSync(path, content)
  return path
}

interface ComposeService {
  ports?: Array<{ host_ip?: string; target: number; published: string }>
  networks: Record<string, { ipv4_address?: string } | null>
  command?: string[]
  environment?: Record<string, string>
}

function renderCompose(environment: string): { services: Record<string, ComposeService>; networks: Record<string, { internal?: boolean }> } {
  const result = spawnSync(
    'docker',
    ['compose', '--env-file', temporaryFile('compose.env', environment), '--file', join(composeDirectory, 'docker-compose.yml'), 'config', '--format', 'json'],
    { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME } }
  )
  if (result.status !== 0) throw new Error(result.stderr)
  return JSON.parse(result.stdout)
}

const filledEnvironment = readFileSync(join(composeDirectory, '.env.example'), 'utf8').replace(/=$/gm, `=${longSecret}`)

describe('docker compose self-host', () => {
  it('declares the proxy as the TLS terminator and protects metrics', async () => {
    const config = await loadConfig(join(composeDirectory, 'apiscope.config.ts'))
    expect(config.production).toMatchObject({
      tlsTerminatedUpstream: true,
      trustedProxies: ['172.30.46.10'],
      metricsToken: 'env:APISCOPE_METRICS_TOKEN'
    })
  })

  it('documents encrypted addresses only', () => {
    const readme = readFileSync(join(composeDirectory, 'README.md'), 'utf8')
    expect(readme).toContain('wss://<APISCOPE_DOMAIN>')
    expect(readme).not.toMatch(/(?:ws|http):\/\/<(?:host|APISCOPE_DOMAIN)>/)
  })

  it.skipIf(!composeAvailable)('publishes only the TLS port to other machines', () => {
    const { services, networks } = renderCompose(filledEnvironment)
    const reachablePorts = Object.entries(services).flatMap(([name, service]) =>
      (service.ports ?? []).filter((port) => port.host_ip !== '127.0.0.1').map((port) => `${name}:${port.target}`)
    )
    expect(reachablePorts).toEqual(['proxy:443'])
    expect(services['proxy']?.networks['edge']?.ipv4_address).toBe('172.30.46.10')
    expect(networks['storage']?.internal).toBe(true)
    expect(Object.keys(services['valkey']?.networks ?? {})).toEqual(['storage'])
  })

  it.skipIf(!composeAvailable)('requires a Valkey password on both ends', () => {
    const { services } = renderCompose(filledEnvironment)
    expect(services['valkey']?.command?.slice(-2)).toEqual(['--requirepass', longSecret])
    expect(services['collector']?.environment?.['APISCOPE_VALKEY_URL']).toBe(`valkey://:${longSecret}@valkey:6379`)
    expect(() => renderCompose(filledEnvironment.replace(/^VALKEY_PASSWORD=.*$/m, 'VALKEY_PASSWORD='))).toThrow(/set VALKEY_PASSWORD in \.env/)
  })
})

interface ChartValues {
  [name: string]: unknown
}

const trustedProxies = ['10.42.0.0/16']

const validValues: ChartValues = {
  image: { repository: 'registry.test/apiscope-collector' },
  valkey: { url: 'valkeys://:valkey-password@valkey:6379' },
  secrets: { sessionSecret: longSecret, clickhousePassword: 'clickhouse', dashboardPasswordHash: 'hash', ingestTokens: { web: 'first-token' } }
}

function renderChart(overrides: ChartValues = {}): string {
  const valuesPath = temporaryFile('values.yaml', JSON.stringify({ ...validValues, ...overrides }))
  const result = spawnSync('helm', ['template', 'release', chartDirectory, '--values', valuesPath], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout
}

function manifest(rendered: string, templateName: string): string {
  return rendered.split(/^---$/m).filter((part) => part.includes(`# Source: apiscope/templates/${templateName}`)).join('\n---\n')
}

async function renderedConfig(rendered: string) {
  const block = manifest(rendered, 'configmap.yaml').split('apiscope.config.ts: |\n')[1] ?? ''
  return loadConfig(temporaryFile('apiscope.config.ts', block.replace(/^ {4}/gm, '')))
}

describe.skipIf(!helmAvailable)('helm chart', () => {
  it('asks for an image repository instead of pulling an image nobody published', () => {
    expect(() => renderChart({ image: { repository: '' } })).toThrow(/image\.repository is required/)
    expect(manifest(renderChart(), 'deployment.yaml')).toContain('image: "registry.test/apiscope-collector:')
  })

  it('refuses an ingress without TLS unless it is explicitly allowed', () => {
    expect(() => renderChart({ ingress: { enabled: true } })).toThrow(/ingress\.tls\.enabled=true/)
    expect(renderChart({ trustedProxies, ingress: { enabled: true, allowInsecure: true } })).toContain('kind: Ingress')
    const secured = manifest(renderChart({ trustedProxies, ingress: { enabled: true, tls: { enabled: true } } }), 'ingress.yaml')
    expect(secured).toContain('secretName: apiscope-tls')
    expect(secured).toMatch(/nginx\.ingress\.kubernetes\.io\/ssl-redirect: ["']true["']/)
    expect(renderChart()).not.toContain('kind: Ingress')
  })

  it('asks for the proxy addresses behind an ingress, so visitors do not share one login limit', () => {
    expect(() => renderChart({ ingress: { enabled: true, tls: { enabled: true } } })).toThrow(/trustedProxies is required/)
  })

  it('requires Valkey credentials and TLS unless it is explicitly allowed', () => {
    expect(() => renderChart({ valkey: {} })).toThrow(/valkey\.url is required/)
    expect(() => renderChart({ valkey: { url: 'valkey://:valkey-password@valkey:6379' } })).toThrow(/valkey\.url must use TLS/)
    for (const url of ['valkeys://valkey:6379', 'valkeys://user@valkey:6379', 'valkeys://user:@valkey:6379', 'valkeys://valkey:6379/0?a:b@c']) {
      expect(() => renderChart({ valkey: { url } }), url).toThrow(/valkey\.url must contain a password/)
    }
    expect(() => renderChart({ valkey: { url: 'valkey://:valkey-password@valkey:6379' } })).not.toThrow(/valkey-password/)
    for (const url of ['rediss://user:p%40ss@valkey:6379/2', 'valkeys://:p@ss@valkey']) expect(renderChart({ valkey: { url } })).toContain(url)
    expect(renderChart({ valkey: { url: 'valkey://valkey:6379', allowInsecure: true } })).toContain('valkey://valkey:6379')
  })

  it('keeps the Valkey url in the Secret and loads as a collector config', async () => {
    const rendered = renderChart()
    expect(manifest(rendered, 'secret.yaml')).toContain('valkey-password')
    expect(rendered.split('valkey-password')).toHaveLength(2)
    expect(manifest(rendered, 'deployment.yaml')).not.toContain('APISCOPE_VALKEY_URL')
    const config = await renderedConfig(rendered)
    expect(config.production?.liveTransport).toEqual({ mode: 'valkey', url: 'env:APISCOPE_VALKEY_URL' })
    expect(config.production).not.toHaveProperty('tlsTerminatedUpstream')
  })

  it('wires the optional secrets, proxies and TLS termination into the config', async () => {
    const rendered = renderChart({
      ingress: { enabled: true, tls: { enabled: true } },
      trustedProxies: ['10.42.0.0/16'],
      secrets: { ...(validValues['secrets'] as object), liveEventSecret: longSecret, metricsToken: longSecret }
    })
    expect((await renderedConfig(rendered)).production).toMatchObject({
      liveTransport: { mode: 'valkey', url: 'env:APISCOPE_VALKEY_URL', secret: 'env:APISCOPE_LIVE_SECRET' },
      metricsToken: 'env:APISCOPE_METRICS_TOKEN',
      trustedProxies: ['10.42.0.0/16'],
      tlsTerminatedUpstream: true
    })
    const secret = manifest(rendered, 'secret.yaml')
    expect(secret).toContain('APISCOPE_LIVE_SECRET')
    expect(secret).toContain('APISCOPE_METRICS_TOKEN')
    expect(() => renderChart({ secrets: { ...(validValues['secrets'] as object), liveEventSecret: 'short' } })).toThrow(/secrets\.liveEventSecret must be at least 32 bytes/)
  })

  it('restarts the pods when a credential or the config changes', () => {
    const checksums = (overrides?: ChartValues) => manifest(renderChart(overrides), 'deployment.yaml').match(/checksum\/\w+: [0-9a-f]{64}/g) ?? []
    const [secretBefore, configBefore] = checksums()
    const [secretAfterRotation, configAfterRotation] = checksums({
      secrets: { ...(validValues['secrets'] as object), ingestTokens: { web: 'second-token' } }
    })
    expect(secretBefore).toMatch(/^checksum\/secret/)
    expect(secretAfterRotation).not.toBe(secretBefore)
    expect(configAfterRotation).toBe(configBefore)
    const [secretAfterConfigChange, configAfterConfigChange] = checksums({ clickhouse: { retentionDays: 7 } })
    expect(secretAfterConfigChange).toBe(secretBefore)
    expect(configAfterConfigChange).not.toBe(configBefore)
  })

  it('limits Valkey to the collector pods when the network policy is on', () => {
    expect(renderChart()).not.toContain('kind: NetworkPolicy')
    expect(() => renderChart({ networkPolicy: { enabled: true } })).toThrow(/networkPolicy\.valkey\.podLabels is required/)
    const policies = manifest(renderChart({ networkPolicy: { enabled: true, valkey: { podLabels: { app: 'valkey' } } } }), 'networkpolicy.yaml')
    expect(policies).toMatch(/podSelector:\s+matchLabels:\s+app: ["']?valkey/)
    expect(policies).toContain('port: 6379')
    const collectorOnly = manifest(renderChart({ networkPolicy: { enabled: true, valkey: { enabled: false } } }), 'networkpolicy.yaml')
    expect(collectorOnly.match(/kind: NetworkPolicy/g)).toHaveLength(1)
  })
})
