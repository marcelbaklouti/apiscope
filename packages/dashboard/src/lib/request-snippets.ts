import type { Span } from './types'

const REDACTED_MARKER = '[redacted]'
const skippedHeaderNames = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
  'te',
  'trailer',
  'expect',
  'traceparent',
  'tracestate',
  'apiscope-load-run'
])
const bodylessMethods = new Set(['GET', 'HEAD'])
const supportedProtocols = new Set(['http:', 'https:'])
const httpTokenPattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const unsafeHeaderValuePattern = /[\u0000-\u0008\u000a-\u001f\u007f]/
const invisibleCharacterPattern = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u
const invisibleCharactersPattern = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu
const ansiQuotedCharactersPattern = /[\\'!\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu
const unrepresentableInBashPattern = /[\u0000\p{Cs}]/u
const curlConfigEscapes: Readonly<Record<string, string>> = {
  '\\': '\\\\',
  '"': '\\"',
  '\t': '\\t',
  '\n': '\\n',
  '\r': '\\r',
  '\v': '\\v'
}

export interface ReproducibleRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: string | null
}

export type ReproducibleRequestResult = { request: ReproducibleRequest } | { refusal: string }

export type SnippetResult = { text: string } | { refusal: string }

export interface RequestReproduction {
  result: ReproducibleRequestResult
  omittedHeaders: string[]
  unsafeHeaders: string[]
  bodyTruncated: boolean
}

function parseBaseUrl(baseUrl: string): URL | null {
  try {
    const parsed = new URL(baseUrl)
    return supportedProtocols.has(parsed.protocol) ? parsed : null
  } catch {
    return null
  }
}

function resolveWithinBase(actualPath: string, base: URL): URL | null {
  const pathAsParsed = actualPath.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, '')
  if (/^[/\\]{2}/.test(pathAsParsed)) return null
  try {
    const resolved = new URL(pathAsParsed, base)
    if (resolved.origin !== base.origin) return null
    if (resolved.username !== base.username || resolved.password !== base.password) return null
    return resolved
  } catch {
    return null
  }
}

function resolveRequest(span: Span, baseUrl: string, headers: Record<string, string>): ReproducibleRequestResult {
  const base = parseBaseUrl(baseUrl)
  if (base === null) return { refusal: 'Enter an App URL that starts with http:// or https:// to copy this request.' }
  if (!httpTokenPattern.test(span.method)) return { refusal: 'The captured method is not a valid HTTP method, so this request can’t be copied.' }
  const url = resolveWithinBase(span.actualPath, base)
  if (url === null) return { refusal: 'The captured path points to a different host than the App URL, so this request can’t be copied.' }
  const capturedBody = span.request?.body
  const body = capturedBody !== undefined && !bodylessMethods.has(span.method.toUpperCase()) ? capturedBody : null
  return { request: { method: span.method, url: url.href, headers, body } }
}

export function reproducibleRequest(span: Span, baseUrl: string): RequestReproduction {
  const headers: Record<string, string> = {}
  const omittedHeaders: string[] = []
  const unsafeHeaders: string[] = []
  for (const [name, value] of Object.entries(span.request?.headers ?? {})) {
    const lowerName = name.toLowerCase()
    if (skippedHeaderNames.has(lowerName)) continue
    if (value.includes(REDACTED_MARKER)) {
      omittedHeaders.push(lowerName)
      continue
    }
    if (!httpTokenPattern.test(lowerName) || unsafeHeaderValuePattern.test(value)) {
      unsafeHeaders.push(lowerName)
      continue
    }
    headers[lowerName] = value
  }
  return {
    result: resolveRequest(span, baseUrl, headers),
    omittedHeaders,
    unsafeHeaders,
    bodyTruncated: span.request?.truncated === true
  }
}

function hexadecimal(value: number, width: number): string {
  return value.toString(16).padStart(width, '0')
}

function utf8Escape(character: string): string {
  return Array.from(new TextEncoder().encode(character), (byte) => `\\x${hexadecimal(byte, 2)}`).join('')
}

function bashQuote(value: string): string {
  if (!value.includes("'") && !invisibleCharacterPattern.test(value)) return `'${value}'`
  return `$'${value.replace(ansiQuotedCharactersPattern, utf8Escape)}'`
}

function curlHeader(name: string, value: string): string {
  return value.trim() === '' ? `${name};` : `${name}: ${value}`
}

export function bashCurlCommand(request: ReproducibleRequest): SnippetResult {
  if ([request.body ?? '', ...Object.values(request.headers)].some((value) => unrepresentableInBashPattern.test(value))) {
    return { refusal: 'The headers or body contain a NUL character or invalid text, which bash and zsh can’t pass to cURL.' }
  }
  const parts = ['curl', '--globoff', '-X', bashQuote(request.method), bashQuote(request.url)]
  for (const [name, value] of Object.entries(request.headers)) {
    parts.push('-H', bashQuote(curlHeader(name, value)))
  }
  if (request.body !== null) parts.push('--data-raw', bashQuote(request.body))
  return { text: parts.join(' ') }
}

function curlConfigLine(option: string, value: string): string {
  return `${option} = "${value.replace(/[\\"\t\n\r\v]/g, (character) => curlConfigEscapes[character] ?? character)}"`
}

function powerShellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export function powerShellCurlCommand(request: ReproducibleRequest): SnippetResult {
  const configLines = [curlConfigLine('request', request.method), curlConfigLine('url', request.url)]
  for (const [name, value] of Object.entries(request.headers)) {
    configLines.push(curlConfigLine('header', curlHeader(name, value)))
  }
  if (request.body !== null && request.body !== '') configLines.push(curlConfigLine('data-raw', request.body))
  if (configLines.some((line) => !/^[\u0020-\u007e]*$/.test(line))) {
    return {
      refusal: 'The headers or body contain characters that Windows PowerShell 5 and PowerShell 7 pass to cURL differently.'
    }
  }
  return { text: `${configLines.map(powerShellQuote).join(', ')} | curl.exe --globoff --config -` }
}

function unicodeEscape(character: string): string {
  return Array.from({ length: character.length }, (unused, index) => `\\u${hexadecimal(character.charCodeAt(index), 4)}`).join('')
}

function javaScriptLiteral(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(invisibleCharactersPattern, (character) => (character === '\n' ? character : unicodeEscape(character)))
}

export function fetchSnippet(request: ReproducibleRequest): SnippetResult {
  const init: Record<string, unknown> = { method: request.method }
  if (Object.keys(request.headers).length > 0) init['headers'] = request.headers
  if (request.body !== null) init['body'] = request.body
  return { text: `await fetch(${javaScriptLiteral(request.url)}, ${javaScriptLiteral(init, 2)})` }
}
