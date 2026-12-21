import { BODY_CAPTURE_LIMIT_BYTES, DEFAULT_REDACTED_HEADERS, DEFAULT_REDACTED_QUERY_PARAMS } from './constants'
import type { CapturedPayload } from './types'

export const REDACTED_VALUE = '[redacted]'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: false })
const NAME_SET_CACHE_LIMIT = 64
const NESTED_URL_DEPTH_LIMIT = 3
const sensitiveParameterPattern = new RegExp(
  [
    'token(?!s|iz)|secret|passw|passphrase|passcode|signature|credential|jwt|assertion|verifier|samlre(quest|sponse)',
    'session(?!s)|(^|_)sess(_|$)|sess_?id|(^|_)otp|otp$|(^|_)pin$',
    '(auth|verification|reset|login|invite|recovery|backup)_?code',
    '(api|access|private|auth|app|user|subscription|functions?|license|encryption|signing|master|shared|client|account|consumer|service)_?key'
  ].join('|')
)
const sensitiveHeaderPattern = /token(?!s|iz)|secret|passw|signature|credential|jwt|assertion|session|cookie|authorization|passcode|(^|-)otp|(^|-)pass$|(^|-)pin$|(api|auth|access|master|functions|subscription|app|private|signing|client)-?key/
const embeddedParameterPattern = /([?&#;])([^=&#?;\s]+)=([^&#\s>"]*)/g
const urlCredentialsPattern = /(:\/\/)[^\s/?#"'<>]+@/g
const pathParameterPattern = /;([^=;/?#]+)=([^;/?#]*)/g
const encodedUrlDelimiterPattern = /%(3f|23|26|3b)/i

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

function separateWords(name: string): string {
  return normalizeParameterName(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2'))
}

function matchesSensitiveParameter(name: string, sensitiveNames: ReadonlySet<string>): boolean {
  const normalized = normalizeParameterName(name)
  if (sensitiveNames.has(normalized) || sensitiveParameterPattern.test(normalized) || sensitiveParameterPattern.test(separateWords(name))) return true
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

function mayContainParameters(value: string): boolean {
  return value.indexOf('?') !== -1 || value.indexOf('#') !== -1 || value.indexOf(';') !== -1
}

function redactEmbeddedParameters(value: string, sensitiveNames: ReadonlySet<string>): string {
  const withoutCredentials = value.indexOf('@') === -1 ? value : value.replace(urlCredentialsPattern, `$1${REDACTED_VALUE}@`)
  if (!mayContainParameters(withoutCredentials)) return withoutCredentials
  return withoutCredentials.replace(embeddedParameterPattern, (match, separator: string, rawName: string, rawValue: string) =>
    matchesSensitiveParameter(decodeParameterName(rawName), sensitiveNames)
      ? `${separator}${rawName}=${REDACTED_VALUE}`
      : `${separator}${rawName}=${redactParameterValue(rawValue, sensitiveNames, 0)}`
  )
}

export function redactTextWithUrls(text: string, additionalRedactedQueryParams: string[] = []): string {
  return redactEmbeddedParameters(text, resolveRedactedQueryNames(additionalRedactedQueryParams))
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
    return decodeURIComponent(plusDecoded)
  } catch {
    return plusDecoded
  }
}

function redactParameterValue(rawValue: string, sensitiveNames: ReadonlySet<string>, depth: number): string {
  const list = rawValue.indexOf(';') === -1 ? rawValue : redactSemicolonParameters(rawValue, sensitiveNames)
  if (depth >= NESTED_URL_DEPTH_LIMIT || !encodedUrlDelimiterPattern.test(list)) return list
  try {
    const decoded = decodeURIComponent(list)
    const isParameterList = decoded.indexOf('?') === -1 && decoded.indexOf('#') === -1
    const redacted = isParameterList
      ? redactParameterList(redactPathParameters(decoded, sensitiveNames), sensitiveNames, depth + 1)
      : redactUrl(decoded, sensitiveNames, depth + 1)
    return redacted === decoded ? list : encodeURIComponent(redacted)
  } catch {
    return list
  }
}

function redactSemicolonParameters(rawValue: string, sensitiveNames: ReadonlySet<string>): string {
  const kept: string[] = []
  let continuesRedactedValue = false
  for (const [index, segment] of rawValue.split(';').entries()) {
    const separatorIndex = segment.indexOf('=')
    if (index === 0 || separatorIndex === -1) {
      if (!continuesRedactedValue) kept.push(segment)
      continue
    }
    const rawName = segment.slice(0, separatorIndex)
    continuesRedactedValue = matchesSensitiveParameter(decodeParameterName(rawName), sensitiveNames)
    kept.push(continuesRedactedValue ? `${rawName}=${REDACTED_VALUE}` : segment)
  }
  return kept.join(';')
}

function redactParameterList(parameterList: string, sensitiveNames: ReadonlySet<string>, depth: number): string {
  return parameterList
    .split('&')
    .map((parameter) => {
      const separatorIndex = parameter.indexOf('=')
      if (separatorIndex === -1) return parameter
      const rawName = parameter.slice(0, separatorIndex)
      if (matchesSensitiveParameter(decodeParameterName(rawName), sensitiveNames)) return `${rawName}=${REDACTED_VALUE}`
      return `${rawName}=${redactParameterValue(parameter.slice(separatorIndex + 1), sensitiveNames, depth)}`
    })
    .join('&')
}

function redactPathParameters(path: string, sensitiveNames: ReadonlySet<string>): string {
  if (path.indexOf(';') === -1) return path
  return path.replace(pathParameterPattern, (match, rawName: string) =>
    matchesSensitiveParameter(decodeParameterName(rawName), sensitiveNames) ? `;${rawName}=${REDACTED_VALUE}` : match
  )
}

function redactFragment(fragment: string, sensitiveNames: ReadonlySet<string>, depth: number): string {
  const queryIndex = fragment.indexOf('?')
  if (queryIndex === -1) return redactParameterList(fragment, sensitiveNames, depth)
  return `${redactPathParameters(fragment.slice(0, queryIndex), sensitiveNames)}?${redactParameterList(fragment.slice(queryIndex + 1), sensitiveNames, depth)}`
}

function redactUrl(url: string, sensitiveNames: ReadonlySet<string>, depth: number): string {
  const fragmentIndex = url.indexOf('#')
  const beforeFragment = fragmentIndex === -1 ? url : url.slice(0, fragmentIndex)
  const fragment = fragmentIndex === -1 ? null : url.slice(fragmentIndex + 1)
  const queryIndex = beforeFragment.indexOf('?')
  const path = queryIndex === -1 ? beforeFragment : beforeFragment.slice(0, queryIndex)
  const query = queryIndex === -1 ? null : beforeFragment.slice(queryIndex + 1)
  const redactedQuery = query === null ? '' : `?${redactParameterList(query, sensitiveNames, depth)}`
  const redactedFragment = fragment === null ? '' : `#${redactFragment(fragment, sensitiveNames, depth)}`
  return `${redactPathParameters(path, sensitiveNames)}${redactedQuery}${redactedFragment}`
}

export function redactUrlQuery(url: string, additionalParams: string[] = []): string {
  if (typeof url !== 'string') return ''
  if (!mayContainParameters(url)) return url
  try {
    return redactUrl(url, resolveRedactedQueryNames(additionalParams), 0)
  } catch {
    return url.split(/[?#;]/)[0] ?? ''
  }
}
