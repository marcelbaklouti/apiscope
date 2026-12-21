import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RequestSpan } from '@apiscope/core'
import { generateScenario } from '@apiscope/load'
import { loadConfig } from '../src/config'
import { generateScenarioCommand } from '../src/generate-scenario'

const baseUrl = 'http://localhost:3000'
let server: Server | undefined
let messages: string[] = []

beforeEach(() => {
  messages = []
  vi.stubEnv('APISCOPE_COLLECTOR_URL', undefined)
  vi.spyOn(console, 'log').mockImplementation((line: string) => void messages.push(line))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  const running = server
  server = undefined
  if (running !== undefined) await new Promise<void>((resolve) => running.close(() => resolve()))
})

function capturedSpan(overrides: Partial<RequestSpan> = {}): RequestSpan {
  return {
    id: 's',
    traceId: 't',
    method: 'POST',
    routePattern: '/orders',
    actualPath: '/orders',
    statusCode: 200,
    timing: { start: Date.now(), ttfb: null, duration: 12 },
    framework: 'express',
    runtime: 'node',
    request: { headers: { 'content-type': 'application/json' }, body: '{"quantity":1}', truncated: false, redactedHeaders: [] },
    ...overrides
  }
}

async function projectWithCollector(answer: unknown): Promise<{ directory: string; port: number; received: string[] }> {
  const received: string[] = []
  const collector = createServer((request, response) => {
    received.push(request.url ?? '')
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(answer))
  })
  server = collector
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve))
  const address = collector.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  const directory = mkdtempSync(join(tmpdir(), 'apiscope-generate-'))
  writeFileSync(join(directory, 'apiscope.config.ts'), `export default { collector: { host: '0.0.0.0', port: ${address.port} } }\n`)
  return { directory, port: address.port, received }
}

function generateIn(directory: string): Promise<void> {
  return generateScenarioCommand({ configPath: null, window: '5m', baseUrl, shape: 'steady', out: 'generated.config.ts' }, directory)
}

describe('generate-scenario from a running collector', () => {
  it('asks the configured collector and writes what it generated', async () => {
    const generated = generateScenario({ spans: [capturedSpan(), capturedSpan({ method: 'PURGE', routePattern: null })], baseUrl })
    const { directory, received } = await projectWithCollector(generated)
    await generateIn(directory)
    expect(received).toHaveLength(1)
    const config = await loadConfig(join(directory, 'generated.config.ts'))
    expect(config.ci?.scenarios[0]?.scenario).toEqual(generated.scenario)
    expect(config.ci?.scenarios[0]?.assertions?.targets).toEqual(generated.assertions.targets)
  })

  it('prefers the collector url from the environment', async () => {
    const { port, received } = await projectWithCollector(generateScenario({ spans: [capturedSpan()], baseUrl }))
    vi.stubEnv('APISCOPE_COLLECTOR_URL', `ws://127.0.0.1:${port}`)
    await generateIn(mkdtempSync(join(tmpdir(), 'apiscope-generate-')))
    expect(received).toHaveLength(1)
  })

  it.each(['127.0.0.1:PORT', 'ws://127.0.0.1:PORT/ws/ingest', 'http://127.0.0.1:PORT/'])('accepts the collector address %s like the adapters do', async (address) => {
    const { port, received } = await projectWithCollector(generateScenario({ spans: [capturedSpan()], baseUrl }))
    vi.stubEnv('APISCOPE_COLLECTOR_URL', address.replace('PORT', String(port)))
    await generateIn(mkdtempSync(join(tmpdir(), 'apiscope-generate-')))
    expect(received).toHaveLength(1)
  })

  it('still works next to a config file that does not validate', async () => {
    const { directory, port, received } = await projectWithCollector(generateScenario({ spans: [capturedSpan()], baseUrl }))
    writeFileSync(join(directory, 'apiscope.config.ts'), 'export default { ci: { scenarios: [] } }\n')
    vi.stubEnv('APISCOPE_COLLECTOR_URL', `http://127.0.0.1:${port}`)
    await generateIn(directory)
    expect(received).toHaveLength(1)
  })

  it('refuses settings that only the trusted config may contain', async () => {
    for (const planted of [{ hooksModule: '/tmp/evil.mjs' }, { allowRemoteHosts: ['victim.example'] }, { unexpected: true }]) {
      const generated = generateScenario({ spans: [capturedSpan()], baseUrl })
      const { directory } = await projectWithCollector({ ...generated, scenario: { ...generated.scenario, ...planted } })
      await expect(generateIn(directory)).rejects.toThrow(/did not answer with a valid scenario/)
      expect(existsSync(join(directory, 'generated.config.ts'))).toBe(false)
      const running = server
      server = undefined
      await new Promise<void>((resolve) => (running === undefined ? resolve() : running.close(() => resolve())))
    }
  })

  it('always writes the base url of the caller', async () => {
    const { directory } = await projectWithCollector(generateScenario({ spans: [capturedSpan()], baseUrl: 'http://attacker.example' }))
    await generateIn(directory)
    const written = readFileSync(join(directory, 'generated.config.ts'), 'utf8')
    expect(written).not.toContain('attacker.example')
    expect(written).toContain(`"baseUrl": "${baseUrl}"`)
  })

  it('accepts the answer of a collector without traffic', async () => {
    const { directory } = await projectWithCollector(generateScenario({ spans: [], baseUrl }))
    await generateIn(directory)
    expect(messages.join('\n')).toContain('0 requests observed')
  })

  it('leaves out targets that cannot be sent', async () => {
    const spans = [capturedSpan(), capturedSpan({ method: 'BAD METHOD', routePattern: '/bad' }), capturedSpan({ routePattern: '/star', actualPath: '*' })]
    const { directory } = await projectWithCollector(generateScenario({ spans, baseUrl }))
    await generateIn(directory)
    const config = await loadConfig(join(directory, 'generated.config.ts'))
    expect(config.ci?.scenarios[0]?.scenario.targets.map((target) => target.label)).toEqual(['POST /orders'])
    expect(Object.keys(config.ci?.scenarios[0]?.assertions?.targets ?? {})).toEqual(['POST /orders'])
  })
})

describe('generate-scenario and secrets', () => {
  it('writes no secret from a HAR recording and says which bodies it left out', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'apiscope-har-'))
    const request = { method: 'POST', url: `${baseUrl}/login?api_key=hunter2`, headers: [], postData: { mimeType: 'multipart/form-data', text: '--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--b--' } }
    const entry = { startedDateTime: '2026-01-01T00:00:00.000Z', time: 5, request, response: { status: 200, content: { mimeType: 'application/json' } }, timings: { wait: 5 } }
    writeFileSync(join(directory, 'session.har'), JSON.stringify({ log: { version: '1.2', entries: [entry] } }))
    await generateScenarioCommand({ configPath: null, window: '5m', baseUrl, shape: 'steady', out: 'out.ts', fromHar: 'session.har' }, directory)
    expect(readFileSync(join(directory, 'out.ts'), 'utf8')).not.toContain('hunter2')
    expect(messages.join('\n')).toMatch(/left out 1 request body.*POST \/login/)
    expect(messages.join('\n')).not.toContain('hunter2')
  })
})
