import { ACTUAL_PATH_MAX_LENGTH, ERROR_MESSAGE_MAX_BYTES, ERROR_STACK_MAX_BYTES, URL_MAX_LENGTH } from './constants'
import { capBody, redactTextWithUrls, redactUrlQuery } from './redact'
import type { SpanError } from './types'

const UNKNOWN_ERROR_MESSAGE = 'Unknown error'
const RAW_URL_SCAN_FACTOR = 4
const urlUserInfo = /^([a-zA-Z][a-zA-Z\d+.-]*:\/\/)[^/?#@]*@/
const absoluteUrlOrigin = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\/[^/?#]*/

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function capPreservingEscapes(path: string, maxLength: number): string {
  if (path.length <= maxLength) return path
  let end = maxLength
  if (isHighSurrogate(path.charCodeAt(end - 1))) end -= 1
  const percentIndex = path.lastIndexOf('%', end - 1)
  if (percentIndex !== -1 && percentIndex >= end - 2) end = percentIndex
  return path.slice(0, end)
}

function withoutOriginAndFragment(rawUrl: string): string {
  const withoutOrigin = rawUrl.replace(absoluteUrlOrigin, '')
  const fragmentIndex = withoutOrigin.indexOf('#')
  return fragmentIndex === -1 ? withoutOrigin : withoutOrigin.slice(0, fragmentIndex)
}

export function buildActualPath(
  rawUrl: string,
  additionalRedactedParams: string[] = [],
  maxLength: number = ACTUAL_PATH_MAX_LENGTH
): string {
  try {
    if (typeof rawUrl !== 'string' || rawUrl === '') return '/'
    const scanned = rawUrl.length > maxLength * RAW_URL_SCAN_FACTOR ? rawUrl.slice(0, maxLength * RAW_URL_SCAN_FACTOR) : rawUrl
    const relative = withoutOriginAndFragment(scanned)
    const rooted = relative.startsWith('/') ? relative : `/${relative}`
    const redacted = redactUrlQuery(rooted, additionalRedactedParams)
    const tidy = redacted.endsWith('?') ? redacted.slice(0, -1) : redacted
    const capped = capPreservingEscapes(tidy === '' ? '/' : tidy, maxLength)
    return capped === '' ? '/' : capped
  } catch {
    return '/'
  }
}

export function buildCapturedUrl(rawUrl: string, additionalRedactedParams: string[] = []): string {
  const scanned = rawUrl.length > URL_MAX_LENGTH * RAW_URL_SCAN_FACTOR ? rawUrl.slice(0, URL_MAX_LENGTH * RAW_URL_SCAN_FACTOR) : rawUrl
  const withoutCredentials = scanned.replace(urlUserInfo, '$1')
  return capPreservingEscapes(redactUrlQuery(withoutCredentials, additionalRedactedParams), URL_MAX_LENGTH)
}

function readProperty(source: object, key: string): unknown {
  try {
    return (source as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function safeString(value: unknown): string | undefined {
  try {
    const text = String(value)
    return text === '[object Object]' ? undefined : text
  } catch {
    return undefined
  }
}

function describeThrownValue(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const message = readProperty(error, 'message')
    if (typeof message === 'string') return message
    return safeString(error) ?? UNKNOWN_ERROR_MESSAGE
  }
  return safeString(error) ?? UNKNOWN_ERROR_MESSAGE
}

export function toSpanError(error: unknown): SpanError {
  try {
    const spanError: SpanError = { message: capBody(redactTextWithUrls(describeThrownValue(error)), ERROR_MESSAGE_MAX_BYTES).body }
    if (typeof error !== 'object' || error === null) return spanError
    const name = readProperty(error, 'name')
    if (typeof name === 'string' && name !== '') spanError.name = name
    const stack = readProperty(error, 'stack')
    if (typeof stack === 'string' && stack !== '') spanError.stack = capBody(redactTextWithUrls(stack), ERROR_STACK_MAX_BYTES).body
    const digest = readProperty(error, 'digest')
    if (typeof digest === 'string' || typeof digest === 'number') spanError.digest = String(digest)
    return spanError
  } catch {
    return { message: UNKNOWN_ERROR_MESSAGE }
  }
}

export const SERVER_ERROR_STATUS = 500

export function errorForResponse(statusCode: number, error: SpanError | undefined): SpanError | undefined {
  return statusCode >= SERVER_ERROR_STATUS ? error : undefined
}
