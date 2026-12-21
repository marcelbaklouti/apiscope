import { buildActualPath, buildCapturedUrl, normalizeSpanId, normalizeTraceId, redactTextWithUrls, type ChildSpan, type RequestSpan, type Runtime } from '@apiscope/core'
import { ExportRequestTally, MAX_ATTRIBUTES_PER_LIST, OtlpValidationError } from './limits'

export interface OtlpAnyValue {
  stringValue?: string
  intValue?: string
  boolValue?: boolean
  doubleValue?: number
}

export interface OtlpKeyValue {
  key: string
  value: OtlpAnyValue
}

export interface OtlpSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: OtlpKeyValue[]
  status?: { code: number; message?: string }
}

export interface OtlpScopeSpans {
  scope: { name: string; version?: string }
  spans: OtlpSpan[]
}

export interface OtlpResourceSpans {
  resource: { attributes: OtlpKeyValue[] }
  scopeSpans: OtlpScopeSpans[]
}

export interface OtlpExportTraceServiceRequest {
  resourceSpans: OtlpResourceSpans[]
}

const scopeName = 'apiscope'

export { OtlpValidationError }

type UnknownRecord = Record<string, unknown>

const unsignedDecimalPattern = /^\d{1,20}$/
const signedDecimalPattern = /^-?\d{1,20}$/
const highestSpanKind = 5
const highestStatusCode = 2
const highestHttpStatusCode = 999
const scannedNameLength = 4096
const traceIdByteLength = 16
const spanIdByteLength = 8
const knownRuntimes: ReadonlySet<string> = new Set<Runtime>(['node', 'bun', 'deno', 'edge'])

function isAbsent(value: unknown): value is undefined | null {
  return value === undefined || value === null
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array)
}

function requireRecord(value: unknown, path: string): UnknownRecord {
  if (!isRecord(value)) throw new OtlpValidationError(path, 'must be an object')
  return value
}

function optionalRecord(value: unknown, path: string): UnknownRecord {
  return isAbsent(value) ? {} : requireRecord(value, path)
}

function optionalArray(value: unknown, path: string): unknown[] {
  if (isAbsent(value)) return []
  if (!Array.isArray(value)) throw new OtlpValidationError(path, 'must be an array')
  return value
}

function optionalString(value: unknown, path: string): string | undefined {
  if (isAbsent(value)) return undefined
  if (typeof value !== 'string') throw new OtlpValidationError(path, 'must be a string')
  return value
}

function optionalInteger(value: unknown, path: string, highest: number): number {
  if (isAbsent(value)) return 0
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > highest) {
    throw new OtlpValidationError(path, `must be an integer between 0 and ${highest}`)
  }
  return value
}

function identifierHex(value: unknown, path: string, byteLength: number): string | undefined {
  if (isAbsent(value)) return undefined
  if (value instanceof Uint8Array) {
    if (value.length === 0) return undefined
    if (value.length !== byteLength) throw new OtlpValidationError(path, `must be ${byteLength} bytes`)
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')
  }
  if (typeof value !== 'string') throw new OtlpValidationError(path, `must be ${byteLength * 2} hex characters`)
  if (value === '') return undefined
  if (value.length !== byteLength * 2 || !/^[0-9a-fA-F]+$/.test(value)) {
    throw new OtlpValidationError(path, `must be ${byteLength * 2} hex characters`)
  }
  return value.toLowerCase()
}

function requiredIdentifierHex(value: unknown, path: string, byteLength: number): string {
  const hex = identifierHex(value, path, byteLength)
  if (hex === undefined) throw new OtlpValidationError(path, `must be ${byteLength * 2} hex characters`)
  return hex
}

function unixNanoString(value: unknown, path: string): string {
  if (isAbsent(value)) return '0'
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  if (typeof value === 'string' && unsignedDecimalPattern.test(value)) return value
  throw new OtlpValidationError(path, 'must be a non-negative integer number of nanoseconds')
}

function anyValueFrom(value: unknown, path: string): OtlpAnyValue {
  const record = optionalRecord(value, path)
  const anyValue: OtlpAnyValue = {}
  const stringValue = optionalString(record['stringValue'], `${path}.stringValue`)
  if (stringValue !== undefined) anyValue.stringValue = stringValue
  const intValue = record['intValue']
  if (!isAbsent(intValue)) {
    if (typeof intValue === 'number' && Number.isSafeInteger(intValue)) anyValue.intValue = String(intValue)
    else if (typeof intValue === 'string' && signedDecimalPattern.test(intValue)) anyValue.intValue = intValue
    else throw new OtlpValidationError(`${path}.intValue`, 'must be an integer')
  }
  const boolValue = record['boolValue']
  if (!isAbsent(boolValue)) {
    if (typeof boolValue !== 'boolean') throw new OtlpValidationError(`${path}.boolValue`, 'must be a boolean')
    anyValue.boolValue = boolValue
  }
  const doubleValue = record['doubleValue']
  if (!isAbsent(doubleValue)) {
    if (typeof doubleValue !== 'number' || !Number.isFinite(doubleValue)) throw new OtlpValidationError(`${path}.doubleValue`, 'must be a finite number')
    anyValue.doubleValue = doubleValue
  }
  return anyValue
}

function attributesFrom(value: unknown, path: string, tally: ExportRequestTally): OtlpKeyValue[] {
  const retained = optionalArray(value, path).slice(0, MAX_ATTRIBUTES_PER_LIST)
  tally.countAttributes(retained.length)
  return retained.map((entry, index) => {
    const entryPath = `${path}[${index}]`
    const record = requireRecord(entry, entryPath)
    const key = record['key']
    if (typeof key !== 'string') throw new OtlpValidationError(`${entryPath}.key`, 'must be a string')
    return { key, value: anyValueFrom(record['value'], `${entryPath}.value`) }
  })
}

function statusFrom(value: unknown, path: string): OtlpSpan['status'] {
  if (isAbsent(value)) return undefined
  const record = requireRecord(value, path)
  const code = optionalInteger(record['code'], `${path}.code`, highestStatusCode)
  const message = optionalString(record['message'], `${path}.message`)
  return message === undefined ? { code } : { code, message }
}

function spanFrom(value: unknown, path: string, tally: ExportRequestTally): OtlpSpan {
  const record = requireRecord(value, path)
  const parentSpanId = identifierHex(record['parentSpanId'], `${path}.parentSpanId`, spanIdByteLength)
  const status = statusFrom(record['status'], `${path}.status`)
  return {
    traceId: requiredIdentifierHex(record['traceId'], `${path}.traceId`, traceIdByteLength),
    spanId: requiredIdentifierHex(record['spanId'], `${path}.spanId`, spanIdByteLength),
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    name: optionalString(record['name'], `${path}.name`) ?? '',
    kind: optionalInteger(record['kind'], `${path}.kind`, highestSpanKind),
    startTimeUnixNano: unixNanoString(record['startTimeUnixNano'], `${path}.startTimeUnixNano`),
    endTimeUnixNano: unixNanoString(record['endTimeUnixNano'], `${path}.endTimeUnixNano`),
    attributes: attributesFrom(record['attributes'], `${path}.attributes`, tally),
    ...(status === undefined ? {} : { status })
  }
}

function scopeSpansFrom(value: unknown, path: string, tally: ExportRequestTally): OtlpScopeSpans {
  const record = requireRecord(value, path)
  const scopeRecord = optionalRecord(record['scope'], `${path}.scope`)
  const version = optionalString(scopeRecord['version'], `${path}.scope.version`)
  const scope = { name: optionalString(scopeRecord['name'], `${path}.scope.name`) ?? '', ...(version === undefined ? {} : { version }) }
  const spans = optionalArray(record['spans'], `${path}.spans`)
  tally.countSpans(spans.length)
  return { scope, spans: spans.map((span, index) => spanFrom(span, `${path}.spans[${index}]`, tally)) }
}

function resourceSpansFrom(value: unknown, path: string, tally: ExportRequestTally): OtlpResourceSpans {
  const record = requireRecord(value, path)
  const resource = optionalRecord(record['resource'], `${path}.resource`)
  const scopeSpans = optionalArray(record['scopeSpans'], `${path}.scopeSpans`)
  tally.countScopeSpans(scopeSpans.length)
  return {
    resource: { attributes: attributesFrom(resource['attributes'], `${path}.resource.attributes`, tally) },
    scopeSpans: scopeSpans.map((entry, index) => scopeSpansFrom(entry, `${path}.scopeSpans[${index}]`, tally))
  }
}

export function validateOtlpExportRequest(input: unknown): OtlpExportTraceServiceRequest {
  const record = requireRecord(input, 'export request')
  const resourceSpans = record['resourceSpans']
  if (!Array.isArray(resourceSpans)) throw new OtlpValidationError('resourceSpans', 'must be an array')
  const tally = new ExportRequestTally()
  tally.countResourceSpans(resourceSpans.length)
  return { resourceSpans: resourceSpans.map((entry, index) => resourceSpansFrom(entry, `resourceSpans[${index}]`, tally)) }
}

function resourceServiceName(resourceSpans: OtlpResourceSpans, fallback: string): string {
  const attribute = resourceSpans.resource.attributes.find((entry) => entry.key === 'service.name')
  const serviceName = attribute?.value.stringValue
  return serviceName === undefined || serviceName === '' ? fallback : serviceName
}

export function groupExportRequestByAppName(request: OtlpExportTraceServiceRequest, fallback: string): Map<string, OtlpExportTraceServiceRequest> {
  const groups = new Map<string, OtlpExportTraceServiceRequest>()
  for (const resourceSpans of request.resourceSpans) {
    const appName = resourceServiceName(resourceSpans, fallback)
    const existing = groups.get(appName)
    if (existing === undefined) {
      groups.set(appName, { resourceSpans: [resourceSpans] })
    } else {
      existing.resourceSpans.push(resourceSpans)
    }
  }
  return groups
}

function millisToNano(millis: number): string {
  return String(BigInt(Math.round(millis * 1_000_000)))
}

function nanoToMillis(nano: string): number {
  return Number(BigInt(nano) / 1_000_000n)
}

function stringAttribute(key: string, value: string): OtlpKeyValue {
  return { key, value: { stringValue: value } }
}

function intAttribute(key: string, value: number): OtlpKeyValue {
  return { key, value: { intValue: String(value) } }
}

function findString(attributes: OtlpKeyValue[], ...keys: string[]): string | undefined {
  for (const key of keys) {
    const found = attributes.find((attribute) => attribute.key === key)
    if (found?.value.stringValue !== undefined) return found.value.stringValue
  }
  return undefined
}

function findInt(attributes: OtlpKeyValue[], ...keys: string[]): number | undefined {
  for (const key of keys) {
    const found = attributes.find((attribute) => attribute.key === key)
    if (found?.value.intValue !== undefined) return Number(found.value.intValue)
    if (found?.value.doubleValue !== undefined) return Math.round(found.value.doubleValue)
  }
  return undefined
}

function runtimeFrom(value: string | undefined): Runtime {
  return value !== undefined && knownRuntimes.has(value) ? (value as Runtime) : 'node'
}

function requestSpanToOtlp(span: RequestSpan): OtlpSpan {
  const start = span.timing.start
  const attributes: OtlpKeyValue[] = [
    stringAttribute('http.request.method', span.method),
    stringAttribute('url.path', span.actualPath),
    stringAttribute('apiscope.framework', span.framework),
    stringAttribute('apiscope.runtime', span.runtime)
  ]
  if (span.routePattern !== null) attributes.push(stringAttribute('http.route', span.routePattern))
  attributes.push(intAttribute('http.response.status_code', span.statusCode))
  if (span.loadRunId !== undefined) attributes.push(stringAttribute('apiscope.load_run_id', span.loadRunId))
  return {
    traceId: normalizeTraceId(span.traceId),
    spanId: normalizeSpanId(span.id),
    ...(span.parentSpanId === undefined ? {} : { parentSpanId: normalizeSpanId(span.parentSpanId) }),
    name: `${span.method} ${span.routePattern ?? span.actualPath}`,
    kind: 2,
    startTimeUnixNano: millisToNano(start),
    endTimeUnixNano: millisToNano(start + span.timing.duration),
    attributes,
    status: span.error === undefined ? { code: span.statusCode >= 500 ? 2 : 1 } : { code: 2, message: span.error.message }
  }
}

function fetchChildAttributes(child: Extract<ChildSpan, { kind: 'fetch' }>): OtlpKeyValue[] {
  const attributes: OtlpKeyValue[] = [
    stringAttribute('http.request.method', child.method),
    stringAttribute('url.full', child.url),
    stringAttribute('apiscope.child.kind', child.kind)
  ]
  if (child.statusCode !== null && child.statusCode !== undefined) {
    attributes.push(intAttribute('http.response.status_code', child.statusCode))
  }
  return attributes
}

function dbChildAttributes(child: Extract<ChildSpan, { kind: 'db' }>): OtlpKeyValue[] {
  const attributes: OtlpKeyValue[] = [
    stringAttribute('db.system.name', child.system),
    stringAttribute('db.query.text', child.statement),
    stringAttribute('db.operation.name', child.operation),
    stringAttribute('apiscope.child.kind', child.kind)
  ]
  if (child.target !== null) attributes.push(stringAttribute('server.address', child.target))
  return attributes
}

function childSpanName(child: ChildSpan): string {
  return child.kind === 'fetch' ? `${child.method} ${child.url}` : `${child.operation} ${child.target ?? child.system}`
}

function childSpanToOtlp(child: ChildSpan): OtlpSpan {
  const start = child.timing.start
  const attributes = child.kind === 'fetch' ? fetchChildAttributes(child) : dbChildAttributes(child)
  return {
    traceId: normalizeTraceId(child.traceId),
    spanId: normalizeSpanId(child.id),
    parentSpanId: normalizeSpanId(child.parentSpanId),
    name: childSpanName(child),
    kind: 3,
    startTimeUnixNano: millisToNano(start),
    endTimeUnixNano: millisToNano(start + child.timing.duration),
    attributes
  }
}

export function spansToExportRequest(
  spans: RequestSpan[],
  childSpans: ChildSpan[],
  resource: { serviceName: string }
): OtlpExportTraceServiceRequest {
  return {
    resourceSpans: [
      {
        resource: { attributes: [stringAttribute('service.name', resource.serviceName)] },
        scopeSpans: [
          {
            scope: { name: scopeName },
            spans: [...spans.map(requestSpanToOtlp), ...childSpans.map(childSpanToOtlp)]
          }
        ]
      }
    ]
  }
}

function statusCodeFrom(attributes: OtlpKeyValue[]): number | null {
  const statusCode = findInt(attributes, 'http.response.status_code', 'http.status_code')
  return statusCode !== undefined && Number.isInteger(statusCode) && statusCode >= 0 && statusCode <= highestHttpStatusCode ? statusCode : null
}

function redactedSpanName(name: string, redactedParams: string[]): string {
  return name
    .slice(0, scannedNameLength)
    .split(' ')
    .map((part) => buildCapturedUrl(part, redactedParams))
    .join(' ')
}

function requestPath(span: OtlpSpan, redactedParams: string[]): string {
  const target = findString(span.attributes, 'url.path', 'http.target', 'http.url')
  return target === undefined ? redactedSpanName(span.name, redactedParams) : buildActualPath(target, redactedParams)
}

export function exportRequestToSpans(request: OtlpExportTraceServiceRequest, additionalRedactedQueryParams: string[] = []): {
  spans: RequestSpan[]
  childSpans: ChildSpan[]
} {
  const spans: RequestSpan[] = []
  const childSpans: ChildSpan[] = []
  for (const resourceSpan of request.resourceSpans) {
    for (const scopeSpan of resourceSpan.scopeSpans) {
      for (const otlpSpan of scopeSpan.spans) {
        const startMillis = nanoToMillis(otlpSpan.startTimeUnixNano)
        const durationMillis = Math.max(0, nanoToMillis(otlpSpan.endTimeUnixNano) - startMillis)
        if (otlpSpan.kind === 2 || otlpSpan.kind === 5) {
          const method = findString(otlpSpan.attributes, 'http.request.method', 'http.method') ?? 'GET'
          const route = findString(otlpSpan.attributes, 'http.route')
          const routePattern = route === undefined ? null : buildCapturedUrl(route, additionalRedactedQueryParams)
          const path = requestPath(otlpSpan, additionalRedactedQueryParams)
          const statusCode = statusCodeFrom(otlpSpan.attributes) ?? 0
          const requestSpan: RequestSpan = {
            id: otlpSpan.spanId,
            traceId: otlpSpan.traceId,
            method,
            routePattern,
            actualPath: path,
            statusCode,
            timing: { start: startMillis, ttfb: null, duration: durationMillis },
            framework: findString(otlpSpan.attributes, 'apiscope.framework') ?? 'otlp',
            runtime: runtimeFrom(findString(otlpSpan.attributes, 'apiscope.runtime'))
          }
          if (otlpSpan.parentSpanId !== undefined) requestSpan.parentSpanId = otlpSpan.parentSpanId
          const loadRunId = findString(otlpSpan.attributes, 'apiscope.load_run_id')
          if (loadRunId !== undefined) requestSpan.loadRunId = loadRunId
          if (otlpSpan.status?.code === 2) {
            requestSpan.error = { message: redactTextWithUrls(otlpSpan.status.message ?? 'error', additionalRedactedQueryParams) }
          }
          spans.push(requestSpan)
        } else {
          const dbSystem = findString(otlpSpan.attributes, 'db.system.name', 'db.system')
          if (dbSystem !== undefined) {
            const statement = findString(otlpSpan.attributes, 'db.query.text', 'db.statement') ?? ''
            const operation = findString(otlpSpan.attributes, 'db.operation.name', 'db.operation') ?? ''
            const target = findString(otlpSpan.attributes, 'server.address', 'db.namespace') ?? null
            const rowCount = findInt(otlpSpan.attributes, 'db.response.returned_rows')
            childSpans.push({
              id: otlpSpan.spanId,
              parentSpanId: otlpSpan.parentSpanId ?? '',
              traceId: otlpSpan.traceId,
              kind: 'db',
              system: dbSystem,
              statement,
              operation,
              target,
              rowCount: rowCount ?? null,
              timing: { start: startMillis, ttfb: null, duration: durationMillis }
            })
          } else {
            const method = findString(otlpSpan.attributes, 'http.request.method', 'http.method') ?? 'GET'
            const capturedUrl = findString(otlpSpan.attributes, 'url.full', 'url.path')
            const url =
              capturedUrl === undefined
                ? redactedSpanName(otlpSpan.name, additionalRedactedQueryParams)
                : buildCapturedUrl(capturedUrl, additionalRedactedQueryParams)
            const statusCode = statusCodeFrom(otlpSpan.attributes)
            childSpans.push({
              id: otlpSpan.spanId,
              parentSpanId: otlpSpan.parentSpanId ?? '',
              traceId: otlpSpan.traceId,
              kind: 'fetch',
              url,
              method,
              statusCode,
              timing: { start: startMillis, ttfb: null, duration: durationMillis }
            })
          }
        }
      }
    }
  }
  return { spans, childSpans }
}
