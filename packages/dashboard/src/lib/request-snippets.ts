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

export interface ReproducibleRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: string | null
  omittedHeaders: string[]
  bodyTruncated: boolean
}

export function reproducibleRequest(span: Span, baseUrl: string): ReproducibleRequest {
  const headers: Record<string, string> = {}
  const omittedHeaders: string[] = []
  for (const [name, value] of Object.entries(span.request?.headers ?? {})) {
    const lowerName = name.toLowerCase()
    if (skippedHeaderNames.has(lowerName)) continue
    if (value.includes(REDACTED_MARKER)) {
      omittedHeaders.push(lowerName)
      continue
    }
    headers[lowerName] = value
  }
  const capturedBody = span.request?.body
  const body = capturedBody !== undefined && !bodylessMethods.has(span.method.toUpperCase()) ? capturedBody : null
  let url: string
  try {
    url = new URL(span.actualPath, baseUrl).toString()
  } catch {
    url = `${baseUrl.replace(/\/$/, '')}${span.actualPath}`
  }
  return { method: span.method, url, headers, body, omittedHeaders, bodyTruncated: span.request?.truncated === true }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function curlCommand(request: ReproducibleRequest): string {
  const parts = ['curl', '-X', shellQuote(request.method), shellQuote(request.url)]
  for (const [name, value] of Object.entries(request.headers)) {
    parts.push('-H', shellQuote(`${name}: ${value}`))
  }
  if (request.body !== null) parts.push('--data-raw', shellQuote(request.body))
  return parts.join(' ')
}

export function fetchSnippet(request: ReproducibleRequest): string {
  const init: Record<string, unknown> = { method: request.method }
  if (Object.keys(request.headers).length > 0) init['headers'] = request.headers
  if (request.body !== null) init['body'] = request.body
  return `await fetch(${JSON.stringify(request.url)}, ${JSON.stringify(init, null, 2)})`
}
