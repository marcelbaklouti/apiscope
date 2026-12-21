import { createServer, type Server } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { mkdtempSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findingsAtOrAbove, runCi, scenarioForStorage } from '../src/ci'
import type { ApiscopeConfig } from '../src/config'

let server: Server

afterEach(async () => {
  if (server?.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
})

async function startTarget(delayMs: number): Promise<string> {
  server = createServer((request, response) => {
    if (request.url === '/health') {
      response.writeHead(200)
      response.end('ok')
      return
    }
    setTimeout(() => {
      response.writeHead(200)
      response.end('ok')
    }, delayMs)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return `http://127.0.0.1:${address.port}`
}

function configFor(baseUrl: string, overrides: Partial<NonNullable<ApiscopeConfig['ci']>>): ApiscopeConfig {
  return {
    ci: {
      readiness: { url: `${baseUrl}/health`, timeoutMs: 5000 },
      scenarios: [
        {
          scenario: {
            name: 'smoke',
            baseUrl,
            targets: [{ method: 'GET', path: '/work' }],
            model: { kind: 'open', phases: [{ durationMs: 800, rps: 30 }] }
          },
          assertions: { errorRateMax: 0.05 }
        }
      ],
      collectorPort: 0,
      adapterTimeoutMs: 0,
      ...overrides
    }
  }
}

async function freePort(): Promise<number> {
  const probe = createNetServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  if (address === null || typeof address === 'string') throw new Error('no address')
  return address.port
}

describe('runCi', () => {
  it('exits 0 when all budgets pass', async () => {
    const baseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const run = await runCi({ config: configFor(baseUrl, {}), cwd })
    expect(run.exitCode).toBe(0)
    expect(run.reportText).toContain('RESULT: PASS')
  })

  it('exits 1 on budget violation and writes reports', async () => {
    const baseUrl = await startTarget(30)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const config = configFor(baseUrl, {})
    config.ci!.scenarios[0]!.assertions = { p95MaxMs: 1 }
    const jsonPath = join(cwd, 'report.json')
    const junitPath = join(cwd, 'report.xml')
    const run = await runCi({ config, cwd, jsonPath, junitPath })
    expect(run.exitCode).toBe(1)
    expect(run.reportText).toContain('FAIL  p95MaxMs')
    expect(existsSync(jsonPath)).toBe(true)
    expect(readFileSync(junitPath, 'utf8')).toContain('<failure')
  })

  it('exits 2 when readiness times out', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const config: ApiscopeConfig = {
      ci: {
        readiness: { url: 'http://127.0.0.1:1/health', timeoutMs: 800, intervalMs: 100 },
        scenarios: [
          {
            scenario: {
              name: 'never',
              baseUrl: 'http://127.0.0.1:1',
              targets: [{ method: 'GET', path: '/' }],
              model: { kind: 'open', phases: [{ durationMs: 100, rps: 5 }] }
            }
          }
        ]
      }
    }
    const run = await runCi({ config, cwd })
    expect(run.exitCode).toBe(2)
  })

  it('exits 2 without ci config', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const run = await runCi({ config: {}, cwd })
    expect(run.exitCode).toBe(2)
  })

  it('deletes its database and exits with 143 when it is terminated during a run', async () => {
    const baseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    const databases = () => (existsSync(join(cwd, '.apiscope')) ? readdirSync(join(cwd, '.apiscope')).filter((name) => name.startsWith('ci-')) : [])
    try {
      const run = runCi({ config: configFor(baseUrl, {}), cwd }).catch(() => undefined)
      await vi.waitFor(() => expect(databases()).not.toEqual([]))
      process.emit('SIGTERM', 'SIGTERM')
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(143), { timeout: 5000 })
      expect(databases()).toEqual([])
      await run
    } finally {
      exit.mockRestore()
    }
  })

  it('says when the configured baseline does not exist', async () => {
    const baseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const run = await runCi({ config: configFor(baseUrl, { baselinePath: 'apiscope-baseline.json' }), cwd })
    expect(run.exitCode).toBe(0)
    expect(run.reportText).toContain('no baseline found at')
  })

  it('writes a baseline and then detects regressions against it', async () => {
    const fastBaseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const baselinePath = join(cwd, 'baseline.json')
    const baselineConfig = configFor(fastBaseUrl, { baselinePath, tolerances: { p95Pct: 10 } })
    const writeRun = await runCi({ config: baselineConfig, cwd, updateBaseline: true })
    expect(writeRun.exitCode).toBe(0)
    expect(existsSync(baselinePath)).toBe(true)
    await new Promise<void>((resolve) => server.close(() => resolve()))

    const slowBaseUrl = await startTarget(120)
    const regressionConfig = configFor(slowBaseUrl, { baselinePath, tolerances: { p95Pct: 10 } })
    const regressionRun = await runCi({ config: regressionConfig, cwd })
    expect(regressionRun.exitCode).toBe(1)
    expect(regressionRun.reportText).toContain('vs baseline')
  })

  it('starts the configured web server with the collector url and stops it afterwards', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const port = await freePort()
    const envFile = join(cwd, 'collector-url.txt')
    const serverScript = [
      "const { writeFileSync } = require('node:fs')",
      `writeFileSync(${JSON.stringify(envFile)}, (process.env.APISCOPE_COLLECTOR_URL ?? '') + ' ' + (process.env.APISCOPE_ENABLED ?? ''))`,
      `require('node:http').createServer((request, response) => { response.writeHead(200); response.end('ok') }).listen(${port}, '127.0.0.1')`
    ].join(';')
    const baseUrl = `http://127.0.0.1:${port}`
    const config = configFor(baseUrl, {
      webServer: { command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(serverScript)}` }
    })
    const run = await runCi({ config, cwd })
    expect(run.exitCode).toBe(0)
    expect(readFileSync(envFile, 'utf8')).toMatch(/^ws:\/\/127\.0\.0\.1:\d+ true$/)
    await expect(fetch(`${baseUrl}/health`)).rejects.toThrow()
  }, 20000)

  it('refuses to reuse an already running target unless allowed', async () => {
    const baseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const refused = await runCi({ config: configFor(baseUrl, { webServer: { command: 'exit 1' } }), cwd })
    expect(refused.exitCode).toBe(2)
    expect(refused.reportText).toContain('reuseExisting')
    const reused = await runCi({ config: configFor(baseUrl, { webServer: { command: 'exit 1', reuseExisting: true } }), cwd })
    expect(reused.exitCode).toBe(0)
  })

  it('runs only the selected scenarios and rejects unknown names', async () => {
    const baseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const config = configFor(baseUrl, {})
    config.ci!.scenarios.push({
      scenario: { name: 'second', baseUrl, targets: [{ method: 'GET', path: '/work' }], model: { kind: 'open', phases: [{ durationMs: 300, rps: 10 }] } }
    })
    const lines: string[] = []
    const selected = await runCi({ config, cwd, scenarioNames: ['second'], log: (line) => lines.push(line) })
    expect(selected.exitCode).toBe(0)
    expect(lines).toContain('running scenario second')
    expect(lines).not.toContain('running scenario smoke')
    const unknown = await runCi({ config, cwd, scenarioNames: ['missing'], log: () => {} })
    expect(unknown.exitCode).toBe(2)
    expect(unknown.reportText).toContain('missing')
  })

  it('appends a markdown summary to the GitHub step summary', async () => {
    const baseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const summaryPath = join(cwd, 'summary.md')
    const previous = process.env.GITHUB_STEP_SUMMARY
    process.env.GITHUB_STEP_SUMMARY = summaryPath
    try {
      const run = await runCi({ config: configFor(baseUrl, {}), cwd, log: () => {} })
      expect(run.exitCode).toBe(0)
    } finally {
      if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY
      else process.env.GITHUB_STEP_SUMMARY = previous
    }
    const summary = readFileSync(summaryPath, 'utf8')
    expect(summary).toContain('## apiscope')
    expect(summary).toContain('| smoke |')
  })
})

describe('captured data of a ci run', () => {
  it('stays private during the run and is deleted afterwards', async () => {
    const baseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const dataDirectory = join(cwd, '.apiscope')
    let filesDuringRun: string[] = []
    const run = await runCi({
      config: configFor(baseUrl, {}),
      cwd,
      log: (line) => {
        if (line.startsWith('running scenario')) filesDuringRun = readdirSync(dataDirectory)
      }
    })
    expect(run.exitCode).toBe(0)
    expect(filesDuringRun.some((name) => name.startsWith('ci-'))).toBe(true)
    expect(statSync(dataDirectory).mode & 0o777).toBe(0o700)
    expect(readdirSync(dataDirectory)).toEqual(['.gitignore'])
  })

  it('is deleted when the collector port is taken', async () => {
    const baseUrl = await startTarget(5)
    const cwd = mkdtempSync(join(tmpdir(), 'apiscope-ci-'))
    const run = await runCi({ config: configFor(baseUrl, { collectorPort: Number(new URL(baseUrl).port) }), cwd, log: () => {} })
    expect(run.exitCode).toBe(2)
    expect(run.reportText).toContain('ci.collectorPort')
    expect(readdirSync(join(cwd, '.apiscope'))).toEqual(['.gitignore'])
  })

  it('stores scenarios without credentials or local module paths', () => {
    const stored = scenarioForStorage({
      name: 'smoke',
      baseUrl: 'http://127.0.0.1:3000',
      targets: [{ method: 'GET', path: '/work?token=hunter2', headers: { authorization: 'Bearer hunter2', accept: 'application/json' } }, { method: 'GET', path: '/plain' }],
      model: { kind: 'closed', concurrency: 1, durationMs: 10 },
      hooksModule: '/home/user/hooks.mjs'
    })
    expect(JSON.stringify(stored)).not.toMatch(/hunter2|hooks\.mjs/)
    expect(stored.targets[0]?.headers?.accept).toBe('application/json')
    expect(stored.targets[1]).toEqual({ method: 'GET', path: '/plain' })
  })
})

describe('findingsAtOrAbove', () => {
  it('selects findings at or above the configured severity', () => {
    const findings = [
      { ruleId: 'a', severity: 'advisory', title: 'A' },
      { ruleId: 'b', severity: 'warning', title: 'B' },
      { ruleId: 'c', severity: 'critical', title: 'C' }
    ]
    expect(findingsAtOrAbove(findings, 'critical').map((finding) => finding.ruleId)).toEqual(['c'])
    expect(findingsAtOrAbove(findings, 'warning').map((finding) => finding.ruleId)).toEqual(['b', 'c'])
  })
})
