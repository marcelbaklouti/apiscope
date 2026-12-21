import { DEFAULT_COLLECTOR_ADDRESS } from './constants'

export type EnvironmentVariables = Readonly<Record<string, string | undefined>>
export type CollectorScheme = 'ws' | 'http'

export const DEFAULT_COLLECTOR_WS_URL = `ws://${DEFAULT_COLLECTOR_ADDRESS}`
export const DEFAULT_COLLECTOR_HTTP_URL = `http://${DEFAULT_COLLECTOR_ADDRESS}`

const truthyValues = new Set(['true', '1', 'yes', 'on'])
const schemePattern = /^([a-zA-Z][a-zA-Z\d+.-]*):\/\//

export function readEnvironmentVariables(): EnvironmentVariables {
  try {
    const runtimeGlobals = globalThis as { process?: { env?: EnvironmentVariables } }
    const environment = runtimeGlobals.process?.env
    return typeof environment === 'object' && environment !== null ? environment : {}
  } catch {
    return {}
  }
}

function readVariable(environment: EnvironmentVariables, name: string): string | undefined {
  try {
    const value = environment[name]
    return typeof value === 'string' ? value.trim() : undefined
  } catch {
    return undefined
  }
}

function isTruthy(value: string | undefined): boolean {
  return value !== undefined && truthyValues.has(value.toLowerCase())
}

export function isAdapterEnabled(
  explicitEnabled: boolean | undefined,
  environment: EnvironmentVariables = readEnvironmentVariables()
): boolean {
  if (explicitEnabled === false) return false
  if (isTruthy(readVariable(environment, 'APISCOPE_DISABLED'))) return false
  if (explicitEnabled === true) return true
  if (isTruthy(readVariable(environment, 'APISCOPE_ENABLED'))) return true
  return readVariable(environment, 'NODE_ENV') !== 'production'
}

const schemeConversions: Record<CollectorScheme, Record<string, string>> = {
  ws: { http: 'ws', https: 'wss', ws: 'ws', wss: 'wss' },
  http: { ws: 'http', wss: 'https', http: 'http', https: 'https' }
}

export function toCollectorScheme(url: string, target: CollectorScheme): string {
  const trimmed = url.trim()
  const match = schemePattern.exec(trimmed)
  if (match === null) return `${target}://${trimmed}`
  const currentScheme = (match[1] ?? '').toLowerCase()
  const convertedScheme = schemeConversions[target][currentScheme]
  if (convertedScheme === undefined) return trimmed
  return `${convertedScheme}://${trimmed.slice(match[0].length)}`
}

const loopbackHostPattern = /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|\[::1\])$/i

export function isInsecureRemoteUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return (parsed.protocol === 'ws:' || parsed.protocol === 'http:') && !loopbackHostPattern.test(parsed.hostname)
  } catch {
    return false
  }
}

export function allowsInsecureTransport(
  explicitlyAllowed: boolean | undefined,
  environment: EnvironmentVariables = readEnvironmentVariables()
): boolean {
  return explicitlyAllowed ?? isTruthy(readVariable(environment, 'APISCOPE_ALLOW_INSECURE_TRANSPORT'))
}

export function insecureTransportMessage(url: string): string {
  return `apiscope: not sending data to ${new URL(url).host}, because the ingest token would travel unencrypted. Use a wss:// or https:// collector URL, or set APISCOPE_ALLOW_INSECURE_TRANSPORT=true if the network is trusted.`
}

export function resolveCollectorUrl(
  explicitUrl: string | undefined,
  target: CollectorScheme,
  environment: EnvironmentVariables = readEnvironmentVariables()
): string {
  const configuredUrl = explicitUrl ?? readVariable(environment, 'APISCOPE_COLLECTOR_URL')
  if (configuredUrl === undefined || configuredUrl.trim() === '') {
    return target === 'ws' ? DEFAULT_COLLECTOR_WS_URL : DEFAULT_COLLECTOR_HTTP_URL
  }
  return toCollectorScheme(configuredUrl, target)
}
