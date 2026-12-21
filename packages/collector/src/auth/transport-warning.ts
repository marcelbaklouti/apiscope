import type { DashboardAuthConfig } from './dashboard-auth'

export interface TransportExposure {
  isLoopback: boolean
  usesTls: boolean
  tlsTerminatedUpstream: boolean
  dashboardMode: DashboardAuthConfig['mode']
  usesIngestTokens: boolean
}

export function plaintextCredentialWarning(exposure: TransportExposure): string | null {
  if (exposure.isLoopback || exposure.usesTls || exposure.tlsTerminatedUpstream) return null
  const exposedCredentials = [
    ...(exposure.dashboardMode === 'password' ? ['dashboard passwords and sessions'] : []),
    ...(exposure.dashboardMode === 'oidc' ? ['dashboard sessions'] : []),
    ...(exposure.usesIngestTokens ? ['ingest tokens'] : [])
  ]
  if (exposedCredentials.length === 0) return null
  return `apiscope: warning: the collector listens on a public address without TLS, so ${exposedCredentials.join(', ')} and captured traffic cross the network unencrypted; set production.tls, or set production.tlsTerminatedUpstream: true if a proxy in front of the collector terminates TLS`
}
