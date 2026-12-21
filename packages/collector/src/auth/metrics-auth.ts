import type { IncomingMessage } from 'node:http'
import { constantTimeEqual } from './constant-time'
import type { DashboardAuthenticator } from './dashboard-auth'

const minimumMetricsTokenLength = 16
const bearerPattern = /^Bearer +(\S+) *$/i

export function createMetricsAuthorizer(
  dashboardAuth: DashboardAuthenticator,
  metricsToken: string | undefined
): (request: IncomingMessage) => Promise<boolean> {
  if (metricsToken !== undefined && metricsToken.length < minimumMetricsTokenLength) {
    throw new Error(
      `apiscope: production.metricsToken must be at least ${minimumMetricsTokenLength} characters long; generate one with \`openssl rand -hex 32\` and reference it as env:NAME or file:/path`
    )
  }
  return async (request) => {
    if (metricsToken !== undefined) {
      const presentedToken = bearerPattern.exec(request.headers.authorization ?? '')?.[1]
      if (presentedToken !== undefined && constantTimeEqual(metricsToken, presentedToken)) return true
      if (dashboardAuth.mode === 'none') return false
    }
    return (await dashboardAuth.authenticate(request)) !== null
  }
}
