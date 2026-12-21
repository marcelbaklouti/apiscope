import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import {
  bashCurlCommand,
  fetchSnippet,
  powerShellCurlCommand,
  reproducibleRequest,
  type ReproducibleRequest,
  type SnippetResult
} from '../src/lib/request-snippets'
import type { Span } from '../src/lib/types'

const run = promisify(execFile)
const baseUrl = 'http://localhost:3000'
const terminalControlPattern = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u

function capturedSpan(overrides: Partial<Span>): Span {
  return {
    id: 'captured',
    traceId: 'trace',
    method: 'POST',
    routePattern: '/api/orders',
    actualPath: '/api/orders',
    statusCode: 200,
    timing: { start: 1, ttfb: 1, duration: 1 },
    framework: 'express',
    runtime: 'node',
    ...overrides
  } as Span
}

function requestFor(overrides: Partial<Span>, base = baseUrl): ReproducibleRequest {
  const { result } = reproducibleRequest(capturedSpan(overrides), base)
  if ('refusal' in result) throw new Error(result.refusal)
  return result.request
}

function textOf(snippet: SnippetResult): string {
  if ('refusal' in snippet) throw new Error(snippet.refusal)
  return snippet.text
}

function seededRandom(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

const hostileFragments = [
  "'", '"', '\\', '`', '$', '$(', ')', '${', '}', ';', '&', '|', '<', '>', '!', '!!', '#', '%', '^', '*', '?', '[1-9]', '{a,b}', '~', '=', '@', '-', ' ',
  '\t', '\n', '\r', '\v', '\u0001', '\u001b[2J', '\u007f', '\u0085', '\u2018', '\u2019', '\u201a', '\u201b', '\u201c', '\u202e', '\u2028', '\ufeff',
  'ü', '😀', 'x27', '41', 'touch pwned', "'; touch pwned; #", "'\\''; touch pwned; '", "' | touch pwned #", '$(touch pwned)', '`touch pwned`', "\\'"
]

function hostileText(random: () => number, fragments: readonly string[]): string {
  return Array.from({ length: Math.floor(random() * 8) }, () => fragments[Math.floor(random() * fragments.length)] ?? '').join('')
}

async function argumentsSeenByBash(command: string, shellArguments: string[] = []): Promise<string[]> {
  const script = `curl() { printf '%s\\0' "$@"; }\ntouch() { printf 'INJECTED\\0'; }\n${command}\n`
  const { stdout } = await run('bash', ['--noprofile', '--norc', ...shellArguments, '-c', script], { maxBuffer: 1024 * 1024 })
  return stdout.split('\0').slice(0, -1)
}

function readPowerShellStringPipeline(command: string): { strings: string[]; remainder: string } {
  const singleQuotes = new Set(["'", '\u2018', '\u2019', '\u201a', '\u201b'])
  const strings: string[] = []
  let position = 0
  while (singleQuotes.has(command[position] ?? '')) {
    position += 1
    let value = ''
    while (position < command.length) {
      const character = command[position] ?? ''
      if (!singleQuotes.has(character)) {
        value += character
        position += 1
      } else if (singleQuotes.has(command[position + 1] ?? '')) {
        value += command[position + 1]
        position += 2
      } else break
    }
    position += 1
    strings.push(value)
    if (command.slice(position, position + 2) !== ', ') break
    position += 2
  }
  return { strings, remainder: command.slice(position) }
}

interface ReceivedRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: string
}

async function withRecordingServer(use: (origin: string, received: ReceivedRequest[]) => Promise<void>): Promise<void> {
  const received: ReceivedRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      received.push({ method: request.method ?? '', url: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks).toString() })
      response.end('ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, received)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function runCurlWithConfig(command: string): Promise<void> {
  const { strings, remainder } = readPowerShellStringPipeline(command)
  expect(remainder).toBe(' | curl.exe --globoff --config -')
  const pending = run('curl', ['--silent', '--noproxy', '*', '--globoff', '--config', '-'])
  pending.child.stdin?.end(`${strings.join('\r\n')}\r\n`)
  await pending
}

test('bash receives exactly the captured values for hostile input', async () => {
  const random = seededRandom(19)
  for (let round = 0; round < 400; round += 1) {
    const request: ReproducibleRequest = {
      method: 'POST',
      url: requestFor({ actualPath: `/${hostileText(random, hostileFragments).replace(/^[\s/\\\p{Cc}]+/u, '')}` }).url,
      headers: { 'x-note': `a${hostileText(random, hostileFragments)}` },
      body: hostileText(random, hostileFragments)
    }
    const command = textOf(bashCurlCommand(request))
    expect(command).not.toMatch(terminalControlPattern)
    expect(await argumentsSeenByBash(command)).toEqual([
      '--globoff', '-X', 'POST', request.url, '-H', `x-note: ${request.headers['x-note']}`, '--data-raw', request.body
    ])
  }
})

test('history expansion in an interactive bash does not change the command', async () => {
  const body = `it's !! and !$ and "!curl" and \\'!x`
  const command = textOf(bashCurlCommand(requestFor({ request: { headers: {}, body, truncated: false, redactedHeaders: [] } })))
  const pending = run('bash', ['--noprofile', '--norc', '-i'], { env: { ...process.env, PS1: '', HISTFILE: '' } })
  pending.child.stdin?.end(`set -o history; set -H\n: marker\nprintf '%s\\0' "!!"\ncurl() { printf '%s\\0' "$@"; }\n${command}\nexit\n`)
  const { stdout } = await pending
  expect(stdout.split('\0')).toContain(': marker')
  expect(stdout.split('\0')).toContain(body)
})

test('PowerShell parses hostile input as string literals only and curl decodes the captured values', async () => {
  const random = seededRandom(47)
  const representable = hostileFragments.filter((fragment) => /^[\t\n\r\v\u0020-\u007e]*$/.test(fragment))
  await withRecordingServer(async (origin, received) => {
    for (let round = 0; round < 60; round += 1) {
      const body = `b${hostileText(random, representable)}`
      const headerValue = `a${hostileText(random, representable).replace(/[\n\r\v]/g, '')}z`
      const request = requestFor(
        { actualPath: `/api?ref=${round}[1-3]{a,b}`, request: { headers: { 'x-note': headerValue }, body, truncated: false, redactedHeaders: [] } },
        origin
      )
      const command = textOf(powerShellCurlCommand(request))
      expect(command).toMatch(/^[\u0020-\u007e]+$/)
      await runCurlWithConfig(command)
      expect(received).toHaveLength(round + 1)
      expect(received[round]).toMatchObject({ method: 'POST', url: new URL(request.url).pathname + new URL(request.url).search, body })
      expect(received[round]?.headers['x-note']).toBe(headerValue)
    }
  })
})

test('PowerShell keeps the reported header injection inside one string', () => {
  const headers = { 'x-note': "a'; Start-Process calc; #" }
  const command = textOf(powerShellCurlCommand(requestFor({ request: { headers, truncated: false, redactedHeaders: [] } })))
  expect(readPowerShellStringPipeline(command)).toEqual({
    strings: ['request = "POST"', 'url = "http://localhost:3000/api/orders"', 'header = "x-note: a\'; Start-Process calc; #"'],
    remainder: ' | curl.exe --globoff --config -'
  })
})

test('values a shell cannot carry are refused instead of copied', () => {
  for (const body of ['Köln', 'a\u2019; Start-Process calc; #', '\u0001', '\0']) {
    expect(powerShellCurlCommand(requestFor({ request: { headers: {}, body, truncated: false, redactedHeaders: [] } }))).toHaveProperty('refusal')
  }
  for (const body of ['a\0b', 'a\ud800b']) {
    expect(bashCurlCommand(requestFor({ request: { headers: {}, body, truncated: false, redactedHeaders: [] } }))).toHaveProperty('refusal')
  }
})

test('malformed headers are left out of every snippet', () => {
  const headers = { '@/etc/passwd': '1', 'x-split': 'a\r\nx-injected: 1', 'x-nul': 'a\0', 'x-tab': 'a\tb', 'x-empty': '' }
  const { result, unsafeHeaders } = reproducibleRequest(capturedSpan({ request: { headers, truncated: false, redactedHeaders: [] } }), baseUrl)
  expect(unsafeHeaders).toEqual(['@/etc/passwd', 'x-split', 'x-nul'])
  expect(result).toMatchObject({ request: { headers: { 'x-tab': 'a\tb', 'x-empty': '' } } })
})

test('one copied command sends one request when the url holds curl glob syntax', async () => {
  await withRecordingServer(async (origin, received) => {
    const request = requestFor({ actualPath: '/api/orders?ref=[1-3]&pick={a,b}', request: { headers: { 'x-empty': '' }, body: '{}', truncated: false, redactedHeaders: [] } }, origin)
    await run('bash', ['--noprofile', '--norc', '-c', `curl() { command curl --silent --noproxy '*' "$@"; }\n${textOf(bashCurlCommand(request))}`])
    expect(received.map(({ url }) => url)).toEqual(['/api/orders?ref=[1-3]&pick={a,b}'])
    expect(received[0]?.headers['x-empty']).toBe('')
  })
})

test('a captured path never changes the host', () => {
  const foreignPaths = [
    '//127.0.0.1:2375/containers/create', '/\\evil.test/a', '\\\\evil.test/a', '\\/evil.test', '/\t/evil.test/a', '/\n\\evil.test', ' //evil.test', '\u0000//evil.test',
    'http://evil.test/a', 'https://localhost:3000/a', 'http:\\\\evil.test', 'javascript:alert(1)', '//localhost:3000/a', '//user@localhost:3000/a'
  ]
  for (const actualPath of foreignPaths) {
    expect(reproducibleRequest(capturedSpan({ actualPath }), baseUrl).result, actualPath).toHaveProperty('refusal')
  }
  for (const actualPath of ['/@evil.test/a', '/a//b', '/:80@evil.test', '/?next=//evil.test', '/%2F%2Fevil.test', '/.//evil.test']) {
    const request = requestFor({ actualPath })
    expect(new URL(request.url).origin, actualPath).toBe(baseUrl)
    expect(textOf(fetchSnippet(request))).toContain(`await fetch("${baseUrl}/`)
  }
})

test('an app url that is not http or https is refused', () => {
  for (const base of ['', 'localhost:3000', 'file:///etc', 'javascript:alert(1)', "http://a b'; calc"]) {
    expect(reproducibleRequest(capturedSpan({}), base).result, base).toHaveProperty('refusal')
  }
})

test('the fetch snippet evaluates to the captured request without raw control characters', () => {
  const body = 'a\u2028\u202e\u0085\u007f\0"\'`${1}\n\u{e0001}'
  const snippet = textOf(fetchSnippet(requestFor({ request: { headers: {}, body, truncated: false, redactedHeaders: [] } })))
  expect(snippet.replaceAll('\n', '')).not.toMatch(terminalControlPattern)
  const evaluate = new Function('fetch', `return ${snippet.replace(/^await /, '')}`) as (fetch: (url: string, init: { body: string }) => string) => string
  expect(evaluate((unused, init) => init.body)).toBe(body)
})
