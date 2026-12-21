import { buildActualPath, redactUrlQuery, type RequestSpan } from '@apiscope/core'

export interface HarNameValue {
  name: string
  value: string
}

export interface HarRequest {
  method: string
  url: string
  httpVersion: string
  headers: HarNameValue[]
  queryString: HarNameValue[]
  cookies: HarNameValue[]
  headersSize: number
  bodySize: number
  postData?: { mimeType: string; text?: string }
}

export interface HarResponse {
  status: number
  statusText: string
  httpVersion: string
  headers: HarNameValue[]
  cookies: HarNameValue[]
  content: { size: number; mimeType: string; text?: string }
  redirectURL: string
  headersSize: number
  bodySize: number
}

export interface HarEntry {
  startedDateTime: string
  time: number
  request: HarRequest
  response: HarResponse
  cache: Record<string, never>
  timings: { send: number; wait: number; receive: number }
  _resourceType?: string
}

export interface HarLog {
  log: {
    version: string
    creator: { name: string; version: string }
    entries: HarEntry[]
    comment?: string
  }
}

export interface SpansToHarOptions {
  baseUrl: string
  creatorVersion: string
}

export interface SpansFromHarOptions {
  origin: string
}

const staticAssetExtensions = /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3)$/i
const staticMimeTypes = /^(?:image\/|font\/|audio\/|video\/|text\/css|text\/javascript|application\/javascript)/i
const staticResourceTypes = new Set(['image', 'font', 'stylesheet', 'script', 'media', 'manifest'])

function headerEntries(headers: Record<string, string> | undefined): HarNameValue[] {
  return Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }))
}

function contentTypeOf(headers: Record<string, string> | undefined): string {
  if (headers === undefined) return ''
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'content-type') return value
  }
  return ''
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function harEntryFromSpan(span: RequestSpan, origin: string): HarEntry {
  const url = new URL(`${origin}${buildActualPath(span.actualPath)}`)
  const requestBody = span.request?.body
  const responseBody = span.response?.body
  const waitMs = span.timing.ttfb ?? span.timing.duration
  return {
    startedDateTime: new Date(span.timing.start).toISOString(),
    time: span.timing.duration,
    request: {
      method: span.method,
      url: url.toString(),
      httpVersion: 'HTTP/1.1',
      headers: headerEntries(span.request?.headers),
      queryString: [...url.searchParams].map(([name, value]) => ({ name, value })),
      cookies: [],
      headersSize: -1,
      bodySize: requestBody === undefined ? 0 : byteLength(requestBody),
      ...(requestBody === undefined ? {} : { postData: { mimeType: contentTypeOf(span.request?.headers), text: requestBody } })
    },
    response: {
      status: span.statusCode,
      statusText: '',
      httpVersion: 'HTTP/1.1',
      headers: headerEntries(span.response?.headers),
      cookies: [],
      content: {
        size: responseBody === undefined ? 0 : byteLength(responseBody),
        mimeType: contentTypeOf(span.response?.headers),
        ...(responseBody === undefined ? {} : { text: responseBody })
      },
      redirectURL: '',
      headersSize: -1,
      bodySize: responseBody === undefined ? -1 : byteLength(responseBody)
    },
    cache: {},
    timings: { send: 0, wait: waitMs, receive: Math.max(0, span.timing.duration - waitMs) }
  }
}

export function spansToHar(spans: RequestSpan[], options: SpansToHarOptions): HarLog {
  const origin = new URL(options.baseUrl).origin
  const entries: HarEntry[] = []
  for (const span of spans) {
    try {
      entries.push(harEntryFromSpan(span, origin))
    } catch {
      continue
    }
  }
  const skipped = spans.length - entries.length
  return {
    log: {
      version: '1.2',
      creator: { name: 'apiscope', version: options.creatorVersion },
      entries,
      ...(skipped === 0 ? {} : { comment: `${skipped} captured request${skipped === 1 ? '' : 's'} could not be exported` })
    }
  }
}

function isHarLog(input: unknown): input is HarLog {
  if (typeof input !== 'object' || input === null) return false
  const log = (input as { log?: unknown }).log
  return typeof log === 'object' && log !== null && Array.isArray((log as { entries?: unknown }).entries)
}

function isStaticAsset(entry: HarEntry, pathname: string): boolean {
  if (entry._resourceType !== undefined && staticResourceTypes.has(entry._resourceType)) return true
  if (staticAssetExtensions.test(pathname)) return true
  return staticMimeTypes.test(entry.response?.content?.mimeType ?? '')
}

export function spansFromHar(input: HarLog, options: SpansFromHarOptions): RequestSpan[] {
  if (!isHarLog(input)) throw new Error('input is not a HAR file: expected an object with log.entries')
  const expectedOrigin = new URL(options.origin).origin
  const spans: RequestSpan[] = []
  input.log.entries.forEach((entry, index) => {
    if (typeof entry?.request?.url !== 'string' || typeof entry.request.method !== 'string') return
    let url: URL
    try {
      url = new URL(entry.request.url)
    } catch {
      return
    }
    if (url.origin !== expectedOrigin) return
    if (isStaticAsset(entry, url.pathname)) return
    const startedAt = Date.parse(entry.startedDateTime)
    const headers: Record<string, string> = {}
    for (const header of entry.request.headers ?? []) {
      if (typeof header?.name !== 'string' || typeof header.value !== 'string') continue
      if (header.name.startsWith(':')) continue
      headers[header.name.toLowerCase()] = header.value
    }
    const postedText: unknown = entry.request.postData?.text
    const body = typeof postedText === 'string' ? postedText : undefined
    spans.push({
      id: `har-${index}`,
      traceId: `har-${index}`,
      method: entry.request.method.toUpperCase(),
      routePattern: null,
      actualPath: redactUrlQuery(`${url.pathname}${url.search}`),
      statusCode: typeof entry.response?.status === 'number' ? entry.response.status : 0,
      timing: {
        start: Number.isFinite(startedAt) ? startedAt : 0,
        ttfb: typeof entry.timings?.wait === 'number' && entry.timings.wait >= 0 ? entry.timings.wait : null,
        duration: typeof entry.time === 'number' && entry.time >= 0 ? entry.time : 0
      },
      framework: 'har',
      runtime: 'node',
      request: { headers, truncated: false, redactedHeaders: [], ...(body === undefined ? {} : { body }) }
    })
  })
  return spans
}
