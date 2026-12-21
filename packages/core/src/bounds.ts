import {
  ACTUAL_PATH_MAX_LENGTH,
  BODY_CAPTURE_LIMIT_BYTES,
  ERROR_MESSAGE_MAX_BYTES,
  ERROR_STACK_MAX_BYTES,
  HEADER_COUNT_MAX,
  HEADER_VALUE_MAX_LENGTH,
  IDENTIFIER_MAX_LENGTH,
  SHORT_TEXT_MAX_LENGTH,
  STATEMENT_MAX_LENGTH,
  URL_MAX_LENGTH
} from './constants'
import type { CapturedPayload, ChildSpan, RequestSpan, RouteRegistryEntry, SpanError } from './types'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function endsInsideSurrogatePair(text: string, end: number): boolean {
  const lastCode = text.charCodeAt(end - 1)
  return lastCode >= 0xd800 && lastCode <= 0xdbff
}

function copyDetachedFromSource(text: string): string {
  return decoder.decode(encoder.encode(text))
}

export function boundText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  const end = endsInsideSurrogatePair(text, maxLength) ? maxLength - 1 : maxLength
  return copyDetachedFromSource(text.slice(0, end))
}

function boundNullableText(text: string | null, maxLength: number): string | null {
  return text === null ? null : boundText(text, maxLength)
}

function boundError(error: SpanError): SpanError {
  return {
    message: boundText(error.message, ERROR_MESSAGE_MAX_BYTES),
    ...(error.name === undefined ? {} : { name: boundText(error.name, SHORT_TEXT_MAX_LENGTH) }),
    ...(error.digest === undefined ? {} : { digest: boundText(error.digest, SHORT_TEXT_MAX_LENGTH) }),
    ...(error.stack === undefined ? {} : { stack: boundText(error.stack, ERROR_STACK_MAX_BYTES) })
  }
}

function boundPayload(payload: CapturedPayload): CapturedPayload {
  const headers = Object.fromEntries(
    Object.entries(payload.headers)
      .slice(0, HEADER_COUNT_MAX)
      .map(([name, value]) => [boundText(name, SHORT_TEXT_MAX_LENGTH), boundText(value, HEADER_VALUE_MAX_LENGTH)])
  )
  const redactedHeaders = payload.redactedHeaders
    .slice(0, HEADER_COUNT_MAX)
    .map((name) => boundText(name, SHORT_TEXT_MAX_LENGTH))
  if (payload.body === undefined) return { headers, truncated: payload.truncated, redactedHeaders }
  const body = boundText(payload.body, BODY_CAPTURE_LIMIT_BYTES)
  return { headers, body, truncated: payload.truncated || body.length < payload.body.length, redactedHeaders }
}

export function boundRequestSpan(span: RequestSpan): RequestSpan {
  return {
    id: span.id,
    traceId: span.traceId,
    ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
    ...(span.loadRunId === undefined || span.loadRunId.length > IDENTIFIER_MAX_LENGTH ? {} : { loadRunId: span.loadRunId }),
    method: boundText(span.method, SHORT_TEXT_MAX_LENGTH),
    routePattern: boundNullableText(span.routePattern, ACTUAL_PATH_MAX_LENGTH),
    actualPath: boundText(span.actualPath, ACTUAL_PATH_MAX_LENGTH),
    statusCode: span.statusCode,
    timing: { start: span.timing.start, ttfb: span.timing.ttfb, duration: span.timing.duration },
    framework: boundText(span.framework, SHORT_TEXT_MAX_LENGTH),
    runtime: span.runtime,
    ...(span.error === undefined ? {} : { error: boundError(span.error) }),
    ...(span.request === undefined ? {} : { request: boundPayload(span.request) }),
    ...(span.response === undefined ? {} : { response: boundPayload(span.response) })
  }
}

export function boundChildSpan(childSpan: ChildSpan): ChildSpan {
  const base = {
    id: childSpan.id,
    parentSpanId: childSpan.parentSpanId,
    traceId: childSpan.traceId,
    timing: { start: childSpan.timing.start, ttfb: childSpan.timing.ttfb, duration: childSpan.timing.duration },
    ...(childSpan.error === undefined ? {} : { error: boundError(childSpan.error) })
  }
  if (childSpan.kind === 'fetch') {
    return {
      ...base,
      kind: 'fetch',
      url: boundText(childSpan.url, URL_MAX_LENGTH),
      method: boundText(childSpan.method, SHORT_TEXT_MAX_LENGTH),
      statusCode: childSpan.statusCode
    }
  }
  return {
    ...base,
    kind: 'db',
    system: boundText(childSpan.system, SHORT_TEXT_MAX_LENGTH),
    statement: boundText(childSpan.statement, STATEMENT_MAX_LENGTH),
    operation: boundText(childSpan.operation, SHORT_TEXT_MAX_LENGTH),
    target: boundNullableText(childSpan.target, SHORT_TEXT_MAX_LENGTH),
    rowCount: childSpan.rowCount
  }
}

export function boundRouteEntry(route: RouteRegistryEntry): RouteRegistryEntry {
  return {
    method: boundText(route.method, SHORT_TEXT_MAX_LENGTH),
    pattern: boundText(route.pattern, ACTUAL_PATH_MAX_LENGTH),
    ...(route.sourceFile === undefined ? {} : { sourceFile: boundText(route.sourceFile, ACTUAL_PATH_MAX_LENGTH) })
  }
}
