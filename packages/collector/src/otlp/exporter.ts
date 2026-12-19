import { credentials, loadPackageDefinition, type ChannelCredentials, type ChannelOptions, type ServiceClientConstructor } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { checkServerIdentity } from 'node:tls'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { spansToExportRequest } from './mapping'
import { encodeExportRequest, protoRootDirectory } from './proto'

export type OtlpProtocol = 'http/json' | 'http/protobuf' | 'grpc'

export interface OtlpExportTlsOptions {
  ca?: string
  cert?: string
  key?: string
}

export interface OtlpExportConfig {
  endpoint: string
  protocol: OtlpProtocol
  headers?: Record<string, string>
  serviceName: string
  tls?: OtlpExportTlsOptions
}

export interface OtlpExporter {
  export(spans: RequestSpan[], childSpans: ChildSpan[]): Promise<void>
  shutdown(): Promise<void>
}

interface TraceServiceClient {
  Export: (request: unknown, callback: (error: unknown) => void) => void
  close?: () => void
}

interface ResolvedEndpoint {
  secure: boolean
  authorityAndPath: string
}

const httpExportTimeoutMillis = 10_000
const schemePattern = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//
const secureSchemesByProtocol: Record<OtlpProtocol, ReadonlySet<string>> = {
  'http/json': new Set(['https']),
  'http/protobuf': new Set(['https']),
  grpc: new Set(['https', 'grpcs'])
}
const plaintextSchemesByProtocol: Record<OtlpProtocol, ReadonlySet<string>> = {
  'http/json': new Set(['http']),
  'http/protobuf': new Set(['http']),
  grpc: new Set(['http', 'grpc'])
}

function resolveEndpoint(config: OtlpExportConfig): ResolvedEndpoint {
  const schemeMatch = schemePattern.exec(config.endpoint)
  const scheme = schemeMatch?.[1]?.toLowerCase()
  const authorityAndPath = schemeMatch === null ? config.endpoint : config.endpoint.slice(schemeMatch[0].length)
  if (scheme === undefined) {
    if (config.protocol === 'grpc') return { secure: true, authorityAndPath }
    throw new Error(`unsupported otlp export endpoint scheme for ${config.protocol}: ${config.endpoint} needs http:// or https://`)
  }
  if (secureSchemesByProtocol[config.protocol].has(scheme)) return { secure: true, authorityAndPath }
  if (plaintextSchemesByProtocol[config.protocol].has(scheme)) return { secure: false, authorityAndPath }
  throw new Error(`unsupported otlp export endpoint scheme ${scheme}:// for ${config.protocol}`)
}

function validateTls(config: OtlpExportConfig, endpoint: ResolvedEndpoint): void {
  const tls = config.tls
  if (tls === undefined) return
  if ((tls.cert === undefined) !== (tls.key === undefined)) {
    throw new Error('otlp export tls cert and key must be configured together')
  }
  if (!endpoint.secure) {
    throw new Error(`otlp export tls is configured but the endpoint ${config.endpoint} is not https`)
  }
}

function logExportFailureOnce(config: OtlpExportConfig): (error: unknown) => void {
  let logged = false
  return (error: unknown) => {
    if (logged) return
    logged = true
    const message = error instanceof Error ? error.message : String(error)
    console.error(`apiscope otlp export to ${config.endpoint} (${config.protocol}) failed: ${message}`)
  }
}

interface HttpPoster {
  post(body: Uint8Array | string, contentType: string): Promise<void>
  close(): void
}

function drainResponse(response: IncomingMessage): Promise<number> {
  return new Promise((resolve, reject) => {
    response.on('error', reject)
    response.on('end', () => resolve(response.statusCode ?? 0))
    response.resume()
  })
}

function createHttpPoster(config: OtlpExportConfig, endpoint: ResolvedEndpoint): HttpPoster {
  const tls = config.tls
  const tracesUrl = new URL(`${config.endpoint.replace(/\/+$/, '')}/v1/traces`)
  const agent = endpoint.secure
    ? new HttpsAgent({
        keepAlive: true,
        ...(tls?.ca === undefined ? {} : { ca: tls.ca }),
        ...(tls?.cert === undefined ? {} : { cert: tls.cert }),
        ...(tls?.key === undefined ? {} : { key: tls.key })
      })
    : new HttpAgent({ keepAlive: true })
  const sendRequest = endpoint.secure ? httpsRequest : httpRequest
  return {
    post(body, contentType) {
      const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
      return new Promise<void>((resolve, reject) => {
        const outgoing = sendRequest(
          tracesUrl,
          {
            method: 'POST',
            agent,
            timeout: httpExportTimeoutMillis,
            headers: { ...(config.headers ?? {}), 'content-type': contentType, 'content-length': String(payload.byteLength) }
          },
          (response) => {
            drainResponse(response).then((statusCode) => {
              if (statusCode >= 200 && statusCode < 300) resolve()
              else reject(new Error(`endpoint answered ${statusCode}`))
            }, reject)
          }
        )
        outgoing.on('timeout', () => outgoing.destroy(new Error(`no response within ${httpExportTimeoutMillis} ms`)))
        outgoing.on('error', reject)
        outgoing.end(payload)
      })
    },
    close() {
      agent.destroy()
    }
  }
}

function createHttpJsonExporter(config: OtlpExportConfig, endpoint: ResolvedEndpoint): OtlpExporter {
  const logFailure = logExportFailureOnce(config)
  const poster = createHttpPoster(config, endpoint)
  return {
    async export(spans, childSpans) {
      try {
        const request = spansToExportRequest(spans, childSpans, { serviceName: config.serviceName })
        await poster.post(JSON.stringify(request), 'application/json')
      } catch (error) {
        logFailure(error)
      }
    },
    async shutdown() {
      poster.close()
    }
  }
}

function createHttpProtobufExporter(config: OtlpExportConfig, endpoint: ResolvedEndpoint): OtlpExporter {
  const logFailure = logExportFailureOnce(config)
  const poster = createHttpPoster(config, endpoint)
  return {
    async export(spans, childSpans) {
      try {
        const request = spansToExportRequest(spans, childSpans, { serviceName: config.serviceName })
        await poster.post(encodeExportRequest(request), 'application/x-protobuf')
      } catch (error) {
        logFailure(error)
      }
    },
    async shutdown() {
      poster.close()
    }
  }
}

const IP_LITERAL_SERVER_NAME = 'ip-literal.invalid'

function hostOfTarget(target: string): string {
  if (target.startsWith('[')) return target.slice(1, target.indexOf(']'))
  const lastColon = target.lastIndexOf(':')
  return lastColon === -1 ? target : target.slice(0, lastColon)
}

function grpcChannelCredentials(config: OtlpExportConfig, endpoint: ResolvedEndpoint, host: string): ChannelCredentials {
  if (!endpoint.secure) return credentials.createInsecure()
  const tls = config.tls
  const verifyOptions = isIP(host) === 0 ? {} : { checkServerIdentity: (_serverName: string, certificate: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(host, certificate) }
  return credentials.createSsl(
    tls?.ca === undefined ? null : Buffer.from(tls.ca),
    tls?.key === undefined ? null : Buffer.from(tls.key),
    tls?.cert === undefined ? null : Buffer.from(tls.cert),
    verifyOptions
  )
}

function grpcChannelOptions(endpoint: ResolvedEndpoint, host: string): ChannelOptions {
  if (!endpoint.secure || isIP(host) === 0) return {}
  return { 'grpc.ssl_target_name_override': IP_LITERAL_SERVER_NAME }
}

function createGrpcExporter(config: OtlpExportConfig, endpoint: ResolvedEndpoint): OtlpExporter {
  const logFailure = logExportFailureOnce(config)
  const definition = loadSync(join(protoRootDirectory, 'opentelemetry', 'proto', 'collector', 'trace', 'v1', 'trace_service.proto'), {
    keepCase: false,
    longs: String,
    enums: Number,
    defaults: true,
    oneofs: true,
    includeDirs: [protoRootDirectory]
  })
  const packageDefinition = loadPackageDefinition(definition) as unknown as {
    opentelemetry: { proto: { collector: { trace: { v1: { TraceService: ServiceClientConstructor } } } } }
  }
  const TraceServiceClient = packageDefinition.opentelemetry.proto.collector.trace.v1.TraceService
  const target = endpoint.authorityAndPath.split('/')[0] ?? endpoint.authorityAndPath
  const host = hostOfTarget(target)
  const client = new TraceServiceClient(target, grpcChannelCredentials(config, endpoint, host), grpcChannelOptions(endpoint, host)) as unknown as TraceServiceClient
  return {
    async export(spans, childSpans) {
      try {
        const request = spansToExportRequest(spans, childSpans, { serviceName: config.serviceName })
        const wireSpans = request.resourceSpans.map((resourceSpan) => ({
          resource: resourceSpan.resource,
          scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
            scope: scopeSpan.scope,
            spans: scopeSpan.spans.map((span) => ({
              traceId: Buffer.from(span.traceId, 'hex'),
              spanId: Buffer.from(span.spanId, 'hex'),
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: Buffer.from(span.parentSpanId, 'hex') }),
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: span.attributes,
              ...(span.status === undefined ? {} : { status: span.status })
            }))
          }))
        }))
        await new Promise<void>((resolve) => {
          client.Export({ resourceSpans: wireSpans }, (error) => {
            if (error) logFailure(error)
            resolve()
          })
        })
      } catch (error) {
        logFailure(error)
      }
    },
    async shutdown() {
      client.close?.()
    }
  }
}

export function createOtlpExporter(config: OtlpExportConfig): OtlpExporter {
  const endpoint = resolveEndpoint(config)
  validateTls(config, endpoint)
  if (config.protocol === 'http/json') return createHttpJsonExporter(config, endpoint)
  if (config.protocol === 'http/protobuf') return createHttpProtobufExporter(config, endpoint)
  return createGrpcExporter(config, endpoint)
}
