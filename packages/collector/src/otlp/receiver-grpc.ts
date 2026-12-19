import { loadPackageDefinition, Server, ServerCredentials, status, type handleUnaryCall, type Metadata, type ServiceClientConstructor, type ServiceError } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import type { IngestAuthenticator } from '../auth/ingest-auth'
import type { TlsOptions } from '../server'
import { exportRequestToSpans, groupExportRequestByAppName, OtlpValidationError, validateOtlpExportRequest, type OtlpExportTraceServiceRequest } from './mapping'
import { protoRootDirectory } from './proto'

export interface OtlpGrpcServerDeps {
  port: number
  host: string
  appName?: string
  ingestAuth?: IngestAuthenticator
  tls?: TlsOptions
  ingest(appName: string, spans: RequestSpan[], childSpans: ChildSpan[]): Promise<void>
}

function requestFromMetadata(metadata: Metadata): IncomingMessage {
  const authorization = metadata.get('authorization')[0]
  const legacyToken = metadata.get('x-apiscope-token')[0]
  const headers: Record<string, string> = {}
  if (typeof authorization === 'string') headers['authorization'] = authorization
  if (typeof legacyToken === 'string') headers['x-apiscope-token'] = legacyToken
  return { headers } as unknown as IncomingMessage
}

export interface OtlpGrpcServer {
  start(): Promise<number>
  stop(): Promise<void>
}

const shutdownGraceMillis = 5_000

function grpcError(code: status, details: string): Partial<ServiceError> {
  return { code, details, message: details, name: 'Error' }
}

function serverCredentials(tls: TlsOptions | undefined): ServerCredentials {
  if (tls === undefined) return ServerCredentials.createInsecure()
  return ServerCredentials.createSsl(
    tls.ca === undefined ? null : Buffer.from(tls.ca),
    [{ private_key: Buffer.from(tls.key), cert_chain: Buffer.from(tls.cert) }],
    tls.requestCert === true
  )
}

export function createOtlpGrpcServer(deps: OtlpGrpcServerDeps): OtlpGrpcServer {
  const fallbackAppName = deps.appName ?? 'otlp'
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
  const TraceServiceDefinition = packageDefinition.opentelemetry.proto.collector.trace.v1.TraceService
  const server = new Server()
  const ingestGroups = async (groups: Map<string, OtlpExportTraceServiceRequest>): Promise<void> => {
    for (const [appName, grouped] of groups) {
      const { spans, childSpans } = exportRequestToSpans(grouped)
      await deps.ingest(appName, spans, childSpans)
    }
  }
  const exportHandler: handleUnaryCall<unknown, Record<string, never>> = (call, callback) => {
    let boundAppName: string | undefined
    if (deps.ingestAuth !== undefined) {
      const identity = deps.ingestAuth.authenticate(requestFromMetadata(call.metadata))
      if (identity === null) {
        callback(grpcError(status.UNAUTHENTICATED, 'unauthorized'))
        return
      }
      if (identity.appName !== '') boundAppName = identity.appName
    }
    let exportRequest: OtlpExportTraceServiceRequest
    try {
      exportRequest = validateOtlpExportRequest(call.request)
    } catch (error) {
      const detail = error instanceof OtlpValidationError ? `: ${error.message}` : ''
      callback(grpcError(status.INVALID_ARGUMENT, `invalid otlp export request${detail}`))
      return
    }
    const groups = boundAppName === undefined ? groupExportRequestByAppName(exportRequest, fallbackAppName) : new Map([[boundAppName, exportRequest]])
    ingestGroups(groups)
      .then(() => callback(null, {}))
      .catch(() => callback(grpcError(status.INTERNAL, 'otlp ingest failed')))
  }
  server.addService(TraceServiceDefinition.service, { Export: exportHandler })
  return {
    start(): Promise<number> {
      return new Promise((resolve, reject) => {
        server.bindAsync(`${deps.host}:${deps.port}`, serverCredentials(deps.tls), (error, boundPort) => {
          if (error) {
            reject(error)
            return
          }
          resolve(boundPort)
        })
      })
    },
    stop(): Promise<void> {
      return new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          server.forceShutdown()
          resolve()
        }, shutdownGraceMillis)
        forceTimer.unref()
        server.tryShutdown(() => {
          clearTimeout(forceTimer)
          resolve()
        })
      })
    }
  }
}
