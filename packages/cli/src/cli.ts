import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  createCollector,
  createDashboardAuthenticator,
  createKeepAllSampler,
  createTailSampler,
  createTokenIngestAuthenticator,
  createValkeyLiveTransport,
  createValkeySharedState,
  type CollectorOptions,
  type DashboardAuthenticator,
  type DashboardAuthenticatorOptions,
  type LiveTransport,
  type Sampler,
  type SharedState
} from '@apiscope/collector'
import { createCollectorClient, startHttpServer, startStdioServer } from '@apiscope/mcp'
import { runCi } from './ci'
import { prepareDataDirectory } from './data-dir'
import { ConfigError, loadConfig, type ApiscopeConfig, type OtlpConfig, type ProductionConfig } from './config'
import { generateScenarioCommand } from './generate-scenario'
import { alreadyInstrumented, detectFramework, installCommand, openBrowser, shouldOpenBrowser } from './onboarding'
import { resolveSecret } from './secrets'
import { resolveStorage } from './storage'

const SHUTDOWN_DEADLINE_MS = 5000

export type CliInvocation =
  | { command: 'dev'; configPath: string | null; open: boolean }
  | { command: 'serve'; configPath: string | null }
  | {
      command: 'ci'
      configPath: string | null
      updateBaseline: boolean
      jsonPath?: string
      junitPath?: string
      markdownPath?: string
      scenarioNames?: string[]
    }
  | {
      command: 'generate-scenario'
      configPath: string | null
      window: string
      baseUrl: string
      shape: 'steady' | 'ramp'
      out: string
      fromHar?: string
    }
  | { command: 'mcp'; http: boolean; port: number | null; collectorUrl: string | null }
  | { command: 'help' }

const defaultGenerateScenarioWindow = '5m'
const defaultGenerateScenarioOut = './apiscope.config.ts'

export function parseCliArgs(argv: string[]): CliInvocation {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      'update-baseline': { type: 'boolean', default: false },
      json: { type: 'string' },
      junit: { type: 'string' },
      markdown: { type: 'string' },
      scenario: { type: 'string', multiple: true },
      window: { type: 'string' },
      'base-url': { type: 'string' },
      shape: { type: 'string' },
      out: { type: 'string' },
      'from-har': { type: 'string' },
      http: { type: 'boolean', default: false },
      port: { type: 'string' },
      collector: { type: 'string' },
      'no-open': { type: 'boolean' },
      help: { type: 'boolean', default: false }
    }
  })
  if (values.help) return { command: 'help' }
  const command = positionals[0] ?? 'dev'
  const configPath = values.config ?? null
  if (command === 'dev') return { command: 'dev', configPath, open: values['no-open'] !== true }
  if (command === 'serve') return { command: 'serve', configPath }
  if (command === 'ci') {
    return {
      command: 'ci',
      configPath,
      updateBaseline: values['update-baseline'] === true,
      ...(values.json === undefined ? {} : { jsonPath: values.json }),
      ...(values.junit === undefined ? {} : { junitPath: values.junit }),
      ...(values.markdown === undefined ? {} : { markdownPath: values.markdown }),
      ...(values.scenario === undefined || values.scenario.length === 0 ? {} : { scenarioNames: values.scenario })
    }
  }
  if (command === 'generate-scenario') {
    if (values['base-url'] === undefined) return { command: 'help' }
    return {
      command: 'generate-scenario',
      configPath,
      window: values.window ?? defaultGenerateScenarioWindow,
      baseUrl: values['base-url'],
      shape: values.shape === 'ramp' ? 'ramp' : 'steady',
      out: values.out ?? defaultGenerateScenarioOut,
      ...(values['from-har'] === undefined ? {} : { fromHar: values['from-har'] })
    }
  }
  if (command === 'mcp') {
    return {
      command: 'mcp',
      http: values.http === true,
      port: values.port === undefined ? null : Number(values.port),
      collectorUrl: values.collector ?? null
    }
  }
  return { command: 'help' }
}

const helpText = `apiscope

usage:
  apiscope [dev] [--config path]        start collector and dashboard
    --no-open                            do not open the dashboard in a browser
  apiscope serve [--config path]        start the production collector
  apiscope ci [--config path]           run scenarios, budgets and diffs
    --update-baseline                   write a new baseline instead of checking
    --json path                         write a json report
    --junit path                        write a junit xml report
    --markdown path                     write a markdown summary (also appended to GITHUB_STEP_SUMMARY)
    --scenario name                     run only this scenario (repeatable)
  apiscope generate-scenario --base-url <url>   turn observed traffic into a scenario
    --window duration                   how far back to look, e.g. 5m (default 5m)
    --shape steady|ramp                 load shape (default steady)
    --out path                          config file to write (default ./apiscope.config.ts)
    --from-har file                     build the scenario from a HAR recording instead of captured traffic
  apiscope mcp [--http] [--port n] [--collector url]   run the mcp server for coding agents
    --http                               serve over streamable http instead of stdio
    --port n                             http port (default 0, an ephemeral port)
    --collector url                      collector base url (default from config or APISCOPE_COLLECTOR_URL)
  apiscope --help
`

export async function resolveConfig(configPath: string | null, cwd: string): Promise<ApiscopeConfig> {
  const effectivePath = configPath ?? join(cwd, 'apiscope.config.ts')
  if (configPath === null && !existsSync(effectivePath)) return {}
  return loadConfig(effectivePath)
}

async function resolveDashboardAuth(
  production: ProductionConfig | undefined,
  sharedState: SharedState | undefined
): Promise<DashboardAuthenticator | undefined> {
  const dashboardAuth = production?.dashboardAuth
  if (dashboardAuth === undefined) return undefined
  const authenticatorOptions: DashboardAuthenticatorOptions = {
    ...(sharedState === undefined ? {} : { sharedState }),
    ...(production?.trustedProxies === undefined ? {} : { trustedProxies: production.trustedProxies })
  }
  if (dashboardAuth.mode === 'none') return createDashboardAuthenticator({ mode: 'none' })
  if (dashboardAuth.mode === 'proxy') return createDashboardAuthenticator(dashboardAuth)
  if (dashboardAuth.mode === 'password') {
    return createDashboardAuthenticator(
      {
        mode: 'password',
        sessionSecret: resolveSecret(dashboardAuth.sessionSecret),
        users: dashboardAuth.users.map((user) => ({
          username: resolveSecret(user.username),
          passwordHash: resolveSecret(user.passwordHash),
          ...(user.displayName === undefined ? {} : { displayName: user.displayName })
        }))
      },
      authenticatorOptions
    )
  }
  return createDashboardAuthenticator(
    {
      mode: 'oidc',
      sessionSecret: resolveSecret(dashboardAuth.sessionSecret),
      issuer: dashboardAuth.issuer,
      clientId: dashboardAuth.clientId,
      clientSecret: resolveSecret(dashboardAuth.clientSecret),
      redirectUri: dashboardAuth.redirectUri,
      ...(dashboardAuth.allowedEmails === undefined ? {} : { allowedEmails: dashboardAuth.allowedEmails }),
      ...(dashboardAuth.allowedDomains === undefined ? {} : { allowedDomains: dashboardAuth.allowedDomains }),
      ...(dashboardAuth.allowedSubjects === undefined ? {} : { allowedSubjects: dashboardAuth.allowedSubjects })
    },
    authenticatorOptions
  )
}

interface LiveBackends {
  hub?: LiveTransport
  sharedState?: SharedState
}

async function resolveLiveBackends(production: ProductionConfig | undefined): Promise<LiveBackends> {
  const liveTransport = production?.liveTransport
  if (liveTransport === undefined || liveTransport.mode === 'memory') return {}
  const valkey = {
    url: resolveSecret(liveTransport.url),
    ...(liveTransport.channel === undefined ? {} : { channel: liveTransport.channel })
  }
  const hub = await createValkeyLiveTransport({
    ...valkey,
    ...(liveTransport.secret === undefined ? {} : { secret: resolveSecret(liveTransport.secret) })
  })
  return { hub, sharedState: await createValkeySharedState(valkey) }
}

async function closeOnFailure<Result>(backends: { hub: LiveTransport | undefined; sharedState: SharedState | undefined }, startupStep: () => Result | Promise<Result>): Promise<Result> {
  try {
    return await startupStep()
  } catch (error) {
    await Promise.allSettled([backends.hub?.close(), backends.sharedState?.close()])
    throw error
  }
}

function resolveSampler(production: ProductionConfig | undefined): Sampler | undefined {
  const sampling = production?.sampling
  if (sampling === undefined || sampling.mode === 'keep-all') return undefined
  return createTailSampler({
    baseProbability: sampling.baseProbability ?? 0,
    ...(sampling.outlierQuantile === undefined ? {} : { outlierQuantile: sampling.outlierQuantile })
  })
}

function resolveOtlpOptions(otlp: OtlpConfig | undefined): Pick<CollectorOptions, 'otlpExport' | 'otlpIngest'> {
  const exportConfig = otlp?.export
  const ingestConfig = otlp?.ingest
  return {
    ...(exportConfig === undefined
      ? {}
      : {
          otlpExport: {
            endpoint: exportConfig.endpoint,
            protocol: exportConfig.protocol,
            serviceName: 'apiscope',
            ...(exportConfig.headers === undefined
              ? {}
              : {
                  headers: Object.fromEntries(
                    Object.entries(exportConfig.headers).map(([key, value]) => [key, resolveSecret(value)])
                  )
                }),
            ...(exportConfig.tls === undefined
              ? {}
              : {
                  tls: Object.fromEntries(
                    Object.entries(exportConfig.tls).flatMap(([field, reference]) => (reference === undefined ? [] : [[field, resolveSecret(reference)]]))
                  )
                })
          }
        }),
    ...(ingestConfig === undefined ? {} : { otlpIngest: ingestConfig })
  }
}

interface StartCollectorServerOptions {
  defaultHost: string
  announce: 'dev' | 'prod'
  open?: boolean
}

async function startCollectorServer(configPath: string | null, options: StartCollectorServerOptions): Promise<void> {
  const cwd = process.cwd()
  const config = await resolveConfig(configPath, cwd)
  const defaultDataDirectory = join(cwd, '.apiscope')
  const dbPath = config.collector?.dbPath ?? join(defaultDataDirectory, 'apiscope.db')
  let dashboardDir: string | undefined
  try {
    const require = createRequire(import.meta.url)
    dashboardDir = join(dirname(require.resolve('@apiscope/dashboard/package.json')), 'dist')
  } catch {
    console.log('dashboard package not found; api only')
  }
  const storage = config.collector?.storage
  const store = await resolveStorage(storage)
  if (storage === undefined) {
    if (dirname(dbPath) === defaultDataDirectory) prepareDataDirectory(defaultDataDirectory)
    else mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  }
  const production = config.production
  const ingestAuthConfig = production?.ingestAuth
  const ingestAuth =
    ingestAuthConfig === undefined || ingestAuthConfig.mode === 'none'
      ? undefined
      : createTokenIngestAuthenticator(ingestAuthConfig.tokens.map((entry) => ({ appName: entry.appName, token: resolveSecret(entry.token) })))
  const { hub, sharedState } = await resolveLiveBackends(production)
  const dashboardAuth = await closeOnFailure({ hub, sharedState }, () => resolveDashboardAuth(production, sharedState))
  const sampler = resolveSampler(production) ?? createKeepAllSampler()
  const tlsConfig = production?.tls
  const tls =
    tlsConfig === undefined
      ? undefined
      : {
          key: resolveSecret(tlsConfig.key),
          cert: resolveSecret(tlsConfig.cert),
          ...(tlsConfig.ca === undefined ? {} : { ca: resolveSecret(tlsConfig.ca) }),
          ...(tlsConfig.requestCert === undefined ? {} : { requestCert: tlsConfig.requestCert })
        }
  const otlpOptions = resolveOtlpOptions(config.otlp)
  const collectorOptions: CollectorOptions = {
    dbPath,
    host: config.collector?.host ?? options.defaultHost,
    port: config.collector?.port ?? 4620,
    ...(config.collector?.retentionRows === undefined ? {} : { retentionRows: config.collector.retentionRows }),
    ...(dashboardDir === undefined ? {} : { dashboardDir }),
    ...(store === undefined ? {} : { store }),
    ...(ingestAuth === undefined ? {} : { ingestAuth }),
    ...(dashboardAuth === undefined ? {} : { dashboardAuth }),
    ...(config.collector?.allowedHosts === undefined ? {} : { allowedHosts: config.collector.allowedHosts }),
    ...(config.collector?.maxBodyBytes === undefined ? {} : { maxBodyBytes: config.collector.maxBodyBytes }),
    ...(config.collector?.load === undefined ? {} : { load: config.collector.load }),
    ...(hub === undefined ? {} : { hub }),
    ...(sharedState === undefined ? {} : { sharedState }),
    ...(production?.metricsToken === undefined ? {} : { metricsToken: resolveSecret(production.metricsToken) }),
    ...(production?.tlsTerminatedUpstream === undefined ? {} : { tlsTerminatedUpstream: production.tlsTerminatedUpstream }),
    sampler,
    ...(tls === undefined ? {} : { tls }),
    ...(production?.allowInsecure === undefined ? {} : { allowInsecure: production.allowInsecure }),
    ...otlpOptions,
    meta: config
  }
  const collector = await closeOnFailure({ hub, sharedState }, () => createCollector(collectorOptions))
  const address = await collector.listen()
  if (collector.store.recoveredFromCorruption) {
    console.log('warning: previous database was corrupt and has been rotated away')
  }
  if (options.announce === 'dev') {
    const dashboardUrl = `http://${address.host}:${address.port}`
    console.log(`apiscope collector listening on ws://${address.host}:${address.port}`)
    console.log(`dashboard: ${dashboardUrl}`)
    const hint = detectFramework(cwd)
    if (hint !== undefined) {
      if (alreadyInstrumented(cwd, hint)) {
        console.log(`\ndetected ${hint.name}, its traffic will appear here`)
      } else {
        console.log(`\ndetected ${hint.name}. Instrument your app:\n`)
        console.log(`  ${installCommand(cwd, hint.adapterPackage)}\n`)
        for (const line of hint.snippet.split('\n')) {
          console.log(line.length === 0 ? '' : `  ${line}`)
        }
        console.log('')
        if (hint.note !== undefined) console.log(`${hint.note}\n`)
      }
    }
    if (shouldOpenBrowser(options.open ?? true)) openBrowser(dashboardUrl)
  } else {
    console.log(`apiscope collector serving on ${address.host}:${address.port}`)
  }
  let stopping = false
  const stop = async () => {
    if (stopping) process.exit(1)
    stopping = true
    setTimeout(() => process.exit(1), SHUTDOWN_DEADLINE_MS).unref()
    await collector.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void stop())
  process.on('SIGTERM', () => void stop())
}

async function runDev(configPath: string | null, open: boolean): Promise<void> {
  await startCollectorServer(configPath, { defaultHost: '127.0.0.1', announce: 'dev', open })
}

async function runServe(configPath: string | null): Promise<void> {
  await startCollectorServer(configPath, { defaultHost: '0.0.0.0', announce: 'prod' })
}

async function resolveCollectorUrl(collectorUrl: string | null, cwd: string): Promise<string> {
  if (collectorUrl !== null) return collectorUrl
  if (process.env.APISCOPE_COLLECTOR_URL !== undefined) return process.env.APISCOPE_COLLECTOR_URL
  const config = await resolveConfig(null, cwd)
  const host = config.collector?.host ?? '127.0.0.1'
  const port = config.collector?.port ?? 4620
  return `http://${host}:${port}`
}

async function runMcp(invocation: Extract<CliInvocation, { command: 'mcp' }>): Promise<void> {
  const collectorUrl = await resolveCollectorUrl(invocation.collectorUrl, process.cwd())
  const client = createCollectorClient(collectorUrl)
  if (invocation.http) {
    const token = process.env.APISCOPE_MCP_TOKEN
    const handle = await startHttpServer(client, {
      port: invocation.port ?? 0,
      ...(token === undefined || token === '' ? {} : { token })
    })
    console.log(`apiscope mcp server listening on http://127.0.0.1:${handle.port}`)
    const stop = async () => {
      await handle.close()
      process.exit(0)
    }
    process.on('SIGINT', () => void stop())
    process.on('SIGTERM', () => void stop())
    return
  }
  await startStdioServer(client)
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const invocation = parseCliArgs(argv)
  if (invocation.command === 'help') {
    console.log(helpText)
    return
  }
  try {
    if (invocation.command === 'dev') {
      await runDev(invocation.configPath, invocation.open)
      return
    }
    if (invocation.command === 'serve') {
      await runServe(invocation.configPath)
      return
    }
    if (invocation.command === 'generate-scenario') {
      await generateScenarioCommand(invocation, process.cwd())
      return
    }
    if (invocation.command === 'mcp') {
      await runMcp(invocation)
      return
    }
    const cwd = process.cwd()
    const config = await resolveConfig(invocation.configPath, cwd)
    const run = await runCi({
      config,
      cwd,
      updateBaseline: invocation.updateBaseline,
      ...(invocation.jsonPath === undefined ? {} : { jsonPath: invocation.jsonPath }),
      ...(invocation.junitPath === undefined ? {} : { junitPath: invocation.junitPath }),
      ...(invocation.markdownPath === undefined ? {} : { markdownPath: invocation.markdownPath }),
      ...(invocation.scenarioNames === undefined ? {} : { scenarioNames: invocation.scenarioNames })
    })
    process.exitCode = run.exitCode
  } catch (error) {
    console.error(error instanceof ConfigError ? error.message : error)
    process.exitCode = 2
  }
}

function invokedAsEntry(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    const resolved = realpathSync(entry)
    return resolved.endsWith('cli.js') || resolved.endsWith('cli.cjs')
  } catch {
    return entry.endsWith('cli.js') || entry.endsWith('cli.cjs')
  }
}
if (invokedAsEntry()) void main()
