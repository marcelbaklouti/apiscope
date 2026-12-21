import { BODY_CAPTURE_LIMIT_BYTES, DEFAULT_REDACTED_HEADERS, DEFAULT_REDACTED_QUERY_PARAMS } from './constants'
import type { CapturedPayload } from './types'

export const REDACTED_VALUE = '[redacted]'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: false })
const NAME_SET_CACHE_LIMIT = 64
const sensitiveParameterPattern = /token(?!s|iz)|secret|passw|passphrase|signature|credential|jwt|assertion|api_?key|access_?key|private_?key/
const sensitiveHeaderPattern = /token(?!s|iz)|secret|passw|signature|credential|jwt|assertion|session|cookie|authorization|api-?key/
const embeddedParameterPattern = /([?&#])([^=&#?\s]+)=([^&#\s>"']*)/g

function createNameSetResolver(
  defaults: readonly string[],
  normalizeName: (name: string) => string
): (additional: readonly string[]) => ReadonlySet<string> {
  const defaultSet: ReadonlySet<string> = new Set(defaults)
  const cache = new Map<string, ReadonlySet<string>>()
  return (additional) => {
    if (additional.length === 0) return defaultSet
    const lowered = additional.map(normalizeName)
    const cacheKey = lowered.join('\n')
    const cached = cache.get(cacheKey)
    if (cached !== undefined) return cached
    const combined: ReadonlySet<string> = new Set([...defaults, ...lowered])
    if (cache.size >= NAME_SET_CACHE_LIMIT) cache.clear()
    cache.set(cacheKey, combined)
    return combined
  }
}

const resolveRedactedHeaderNames = createNameSetResolver(DEFAULT_REDACTED_HEADERS, (name) => name.toLowerCase())
const resolveRedactedQueryNames = createNameSetResolver(DEFAULT_REDACTED_QUERY_PARAMS, normalizeParameterName)

function normalizeParameterName(name: string): string {
  return name.toLowerCase().replace(/-/g, '_')
}

function matchesSensitiveParameter(name: string, sensitiveNames: ReadonlySet<string>): boolean {
  const normalized = normalizeParameterName(name)
  if (sensitiveNames.has(normalized) || sensitiveParameterPattern.test(normalized)) return true
  const innermostName = normalized.split(/[.[\]]+/).filter((part) => part !== '').at(-1)
  return innermostName !== undefined && sensitiveNames.has(innermostName)
}

export function isSensitiveParameterName(name: string, additionalParams: string[] = []): boolean {
  return matchesSensitiveParameter(name, resolveRedactedQueryNames(additionalParams))
}

export function isSensitiveHeaderName(name: string, additionalRedacted: string[] = []): boolean {
  const lowered = name.toLowerCase()
  return resolveRedactedHeaderNames(additionalRedacted).has(lowered) || sensitiveHeaderPattern.test(lowered)
}

function redactEmbeddedParameters(value: string, sensitiveNames: ReadonlySet<string>): string {
  if (value.indexOf('?') === -1 && value.indexOf('#') === -1) return value
  return value.replace(embeddedParameterPattern, (match, separator: string, rawName: string) =>
    matchesSensitiveParameter(decodeParameterName(rawName), sensitiveNames) ? `${separator}${rawName}=${REDACTED_VALUE}` : match
  )
}

export function redactHeaders(
  headers: Record<string, string>,
  additionalRedacted: string[] = [],
  additionalRedactedQueryParams: string[] = []
): { headers: Record<string, string>; redactedHeaders: string[] } {
  const redactedNames = resolveRedactedHeaderNames(additionalRedacted)
  const redactedParameterNames = resolveRedactedQueryNames(additionalRedactedQueryParams)
  const outputHeaders: Record<string, string> = {}
  const redactedHeaders: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':')) continue
    const lowered = name.toLowerCase()
    if (redactedNames.has(lowered) || sensitiveHeaderPattern.test(lowered)) {
      outputHeaders[name] = REDACTED_VALUE
      redactedHeaders.push(lowered)
    } else {
      outputHeaders[name] = redactEmbeddedParameters(value, redactedParameterNames)
    }
  }
  return { headers: outputHeaders, redactedHeaders }
}

export function capBody(body: string, limitBytes = BODY_CAPTURE_LIMIT_BYTES): { body: string; truncated: boolean } {
  const encoded = encoder.encode(body)
  if (encoded.byteLength <= limitBytes) return { body, truncated: false }
  let end = limitBytes
  while (end > 0 && (encoded[end]! & 0b11000000) === 0b10000000) end -= 1
  return { body: decoder.decode(encoded.subarray(0, end)), truncated: true }
}

export function buildCapturedPayload(
  headers: Record<string, string>,
  body: string | undefined,
  options: { additionalRedacted?: string[]; additionalRedactedQueryParams?: string[]; limitBytes?: number } = {}
): CapturedPayload {
  const redacted = redactHeaders(headers, options.additionalRedacted ?? [], options.additionalRedactedQueryParams ?? [])
  if (body === undefined) {
    return { headers: redacted.headers, truncated: false, redactedHeaders: redacted.redactedHeaders }
  }
  const capped = capBody(body, options.limitBytes ?? BODY_CAPTURE_LIMIT_BYTES)
  return {
    headers: redacted.headers,
    body: capped.body,
    truncated: capped.truncated,
    redactedHeaders: redacted.redactedHeaders
  }
}

function decodeParameterName(rawName: string): string {
  const plusDecoded = rawName.replace(/\+/g, ' ')
  try {
    return decodeURIComponent(plusDecoded).toLowerCase()
  } catch {
    return plusDecoded.toLowerCase()
  }
}

function redactParameterList(parameterList: string, sensitiveNames: ReadonlySet<string>): string {
  return parameterList
    .split('&')
    .map((parameter) => {
      const separatorIndex = parameter.indexOf('=')
      if (separatorIndex === -1) return parameter
      const rawName = parameter.slice(0, separatorIndex)
      return matchesSensitiveParameter(decodeParameterName(rawName), sensitiveNames) ? `${rawName}=${REDACTED_VALUE}` : parameter
    })
    .join('&')
}

export function redactUrlQuery(url: string, additionalParams: string[] = []): string {
  if (typeof url !== 'string') return ''
  if (url.indexOf('?') === -1 && url.indexOf('#') === -1) return url
  try {
    const sensitiveNames = resolveRedactedQueryNames(additionalParams)
    const fragmentIndex = url.indexOf('#')
    const beforeFragment = fragmentIndex === -1 ? url : url.slice(0, fragmentIndex)
    const fragment = fragmentIndex === -1 ? null : url.slice(fragmentIndex + 1)
    const queryIndex = beforeFragment.indexOf('?')
    const base = queryIndex === -1 ? beforeFragment : beforeFragment.slice(0, queryIndex)
    const query = queryIndex === -1 ? null : beforeFragment.slice(queryIndex + 1)
    const redactedQuery = query === null ? '' : `?${redactParameterList(query, sensitiveNames)}`
    const redactedFragment = fragment === null ? '' : `#${redactParameterList(fragment, sensitiveNames)}`
    return `${base}${redactedQuery}${redactedFragment}`
  } catch {
    return url.split(/[?#]/)[0] ?? ''
  }
}
