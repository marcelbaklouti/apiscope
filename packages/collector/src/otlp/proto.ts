import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import protobuf, { type Root, type Type } from 'protobufjs'
import { validateOtlpExportRequest, type OtlpExportTraceServiceRequest, type OtlpKeyValue, type OtlpResourceSpans, type OtlpScopeSpans, type OtlpSpan } from './mapping'

function findProtoRootDirectory(startDirectory: string): string {
  let candidate = startDirectory
  for (let depth = 0; depth < 6; depth += 1) {
    const protoCandidate = join(candidate, 'proto')
    if (existsSync(join(protoCandidate, 'opentelemetry'))) return protoCandidate
    const parent = dirname(candidate)
    if (parent === candidate) break
    candidate = parent
  }
  throw new Error('unable to locate the vendored otlp proto directory')
}

export const protoRootDirectory = findProtoRootDirectory(dirname(fileURLToPath(import.meta.url)))

let cachedRoot: Root | undefined
let cachedType: Type | undefined

export function loadTraceProtoRoot(): Root {
  if (cachedRoot !== undefined) return cachedRoot
  const root = new protobuf.Root()
  root.resolvePath = (_origin, target) => (isAbsolute(target) ? target : join(protoRootDirectory, target))
  root.loadSync('opentelemetry/proto/collector/trace/v1/trace_service.proto')
  root.resolveAll()
  cachedRoot = root
  return root
}

function exportRequestType(): Type {
  if (cachedType !== undefined) return cachedType
  cachedType = loadTraceProtoRoot().lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest')
  return cachedType
}

function hexToBytes(hex: string): Buffer {
  return Buffer.from(hex, 'hex')
}

function attributeToWire(attribute: OtlpKeyValue): Record<string, unknown> {
  return { key: attribute.key, value: attribute.value }
}

function spanToWire(span: OtlpSpan): Record<string, unknown> {
  return {
    traceId: hexToBytes(span.traceId),
    spanId: hexToBytes(span.spanId),
    ...(span.parentSpanId === undefined ? {} : { parentSpanId: hexToBytes(span.parentSpanId) }),
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: span.startTimeUnixNano,
    endTimeUnixNano: span.endTimeUnixNano,
    attributes: span.attributes.map(attributeToWire),
    ...(span.status === undefined ? {} : { status: span.status })
  }
}

function scopeSpansToWire(scopeSpans: OtlpScopeSpans): Record<string, unknown> {
  return {
    scope: scopeSpans.scope,
    spans: scopeSpans.spans.map(spanToWire)
  }
}

function resourceSpansToWire(resourceSpans: OtlpResourceSpans): Record<string, unknown> {
  return {
    resource: { attributes: resourceSpans.resource.attributes.map(attributeToWire) },
    scopeSpans: resourceSpans.scopeSpans.map(scopeSpansToWire)
  }
}

export function encodeExportRequest(request: OtlpExportTraceServiceRequest): Uint8Array {
  const type = exportRequestType()
  const wirePayload = {
    resourceSpans: request.resourceSpans.map(resourceSpansToWire)
  }
  const message = type.create(wirePayload)
  return type.encode(message).finish()
}

export function decodeExportRequest(bytes: Uint8Array): OtlpExportTraceServiceRequest {
  const type = exportRequestType()
  const decoded = type.decode(bytes)
  return validateOtlpExportRequest(type.toObject(decoded, { longs: String, enums: Number, bytes: Buffer, arrays: true }))
}
