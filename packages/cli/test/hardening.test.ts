import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config'
import { prepareDataDirectory, removeAbandonedRunDatabases } from '../src/data-dir'
import { generateScenarioCommand, scenarioConfigModule } from '../src/generate-scenario'

function writeConfig(content: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'apiscope-config-'))
  const configPath = join(directory, 'apiscope.config.ts')
  writeFileSync(configPath, content)
  return configPath
}

describe('generated scenario module', () => {
  it('quotes the base url as a string literal', () => {
    const hostileBaseUrl = "http://127.0.0.1:3000'}); process.exit(1); ({a:'"
    const source = scenarioConfigModule({
      scenario: { name: 'generated', baseUrl: hostileBaseUrl, targets: [{ method: 'GET', path: '/' }], model: { kind: 'open', phases: [{ durationMs: 1000, rps: 1 }] } },
      assertions: { p95MaxMs: 10, errorRateMax: 0.01, routes: [] },
      observed: { totalRequests: 1, peakRps: 1, windowMs: 1000 }
    } as never)
    expect(source).toContain(`readiness: { url: ${JSON.stringify(`${hostileBaseUrl}/health`)} }`)
  })
})

describe('local data directory', () => {
  it('is private to the user and ignored by git', () => {
    const projectDirectory = mkdtempSync(join(tmpdir(), 'apiscope-project-'))
    const dataDirectory = join(projectDirectory, '.apiscope')
    prepareDataDirectory(dataDirectory)
    expect(statSync(dataDirectory).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(dataDirectory, '.gitignore'), 'utf8')).toBe('*\n!baseline.json\n')
  })
})

describe('abandoned ci databases', () => {
  it('removes run databases older than a day and nothing else', () => {
    const directory = mkdtempSync(join(tmpdir(), 'apiscope-abandoned-'))
    const identifier = '0b0e7c1e-6a55-4d8e-9d59-3b6b0a7c1f11'
    const names = [`ci-12-${identifier}.db`, `ci-12-${identifier}.db-wal`, `ci-13-${identifier}.db`, 'dev.db', 'baseline.json']
    const twoDaysAgo = Date.now() / 1000 - 2 * 24 * 60 * 60
    for (const name of names) {
      writeFileSync(join(directory, name), 'content')
      if (!name.startsWith('ci-13')) utimesSync(join(directory, name), twoDaysAgo, twoDaysAgo)
    }
    removeAbandonedRunDatabases(directory)
    expect(readdirSync(directory).sort()).toEqual(['baseline.json', `ci-13-${identifier}.db`, 'dev.db'])
  })
})

describe('config loading', () => {
  it('leaves no transpiled copy of the config in a shared cache directory', async () => {
    const sharedTemporaryDirectory = mkdtempSync(join(tmpdir(), 'apiscope-shared-tmp-'))
    const marker = `marker-${Date.now()}`
    const configPath = writeConfig(`const marker: string = '${marker}'\nexport default { collector: { allowedHosts: [marker] } }\n`)
    const previous = process.env.TMPDIR
    process.env.TMPDIR = sharedTemporaryDirectory
    try {
      expect((await loadConfig(configPath)).collector?.allowedHosts).toEqual([marker])
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
    }
    expect(readdirSync(sharedTemporaryDirectory)).toEqual([])
    const packageCache = join(import.meta.dirname, '../node_modules/.cache/jiti')
    const cachedSources = existsSync(packageCache) ? readdirSync(packageCache).map((name) => readFileSync(join(packageCache, name), 'utf8')) : []
    expect(cachedSources.some((source) => source.includes(marker))).toBe(false)
  })
})

describe('collector load policy config', () => {
  it('accepts a server-side load policy and allowed hosts', async () => {
    const configPath = writeConfig(`
      export default {
        collector: {
          allowedHosts: ['apiscope.internal'],
          maxBodyBytes: 1048576,
          load: { allowRemoteHosts: ['staging.example.com'], maxRps: 500, maxDurationMs: 60000, maxWorkers: 2, maxConcurrency: 50, maxTargets: 10 }
        }
      }
    `)
    const config = await loadConfig(configPath)
    expect(config.collector?.load?.allowRemoteHosts).toEqual(['staging.example.com'])
    expect(config.collector?.allowedHosts).toEqual(['apiscope.internal'])
  })

  it('reports the exact path for an invalid load policy', async () => {
    const configPath = writeConfig(`export default { collector: { load: { maxRps: -1 } } }`)
    await expect(loadConfig(configPath)).rejects.toThrow(/collector\.load\.maxRps/)
  })
})

describe('generate-scenario --from-har', () => {
  it('writes a scenario built from the HAR entries of the base url origin', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'apiscope-har-'))
    const harPath = join(directory, 'session.har')
    const entry = (url: string, startedDateTime: string) => ({
      startedDateTime,
      time: 20,
      request: { method: 'GET', url, httpVersion: 'HTTP/1.1', headers: [{ name: 'accept', value: 'application/json' }], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
      response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [], cookies: [], content: { size: 0, mimeType: 'application/json' }, redirectURL: '', headersSize: -1, bodySize: 0 },
      cache: {},
      timings: { send: 0, wait: 15, receive: 5 }
    })
    writeFileSync(
      harPath,
      JSON.stringify({
        log: {
          version: '1.2',
          creator: { name: 'test', version: '1' },
          entries: [entry('http://localhost:3000/api/items', '2026-01-01T00:00:00.000Z'), entry('http://localhost:3000/api/items', '2026-01-01T00:00:01.000Z'), entry('https://other.example/x', '2026-01-01T00:00:02.000Z')]
        }
      })
    )
    await generateScenarioCommand(
      { configPath: null, window: '5m', baseUrl: 'http://localhost:3000', shape: 'steady', out: 'apiscope.config.ts', fromHar: harPath },
      directory
    )
    const written = readFileSync(join(directory, 'apiscope.config.ts'), 'utf8')
    expect(written).toContain('"path": "/api/items"')
    expect(written).not.toContain('other.example')
  })

  it('fails clearly when the HAR has no entries for the base url', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'apiscope-har-'))
    const harPath = join(directory, 'empty.har')
    writeFileSync(harPath, JSON.stringify({ log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [] } }))
    await expect(
      generateScenarioCommand({ configPath: null, window: '5m', baseUrl: 'http://localhost:3000', shape: 'steady', out: 'x.ts', fromHar: harPath }, directory)
    ).rejects.toThrow(/http:\/\/localhost:3000/)
  })
})
