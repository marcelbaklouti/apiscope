import type { ChildSpan, RequestSpan } from '@apiscope/core'
import type { IngestAuthenticator } from '../auth/ingest-auth'
import { readRawBody, sendJson, type DynamicHandler } from '../server'
import { assertDecodableJsonSize } from './limits'
import { exportRequestToSpans, groupExportRequestByAppName, OtlpValidationError, validateOtlpExportRequest, type OtlpExportTraceServiceRequest } from './mapping'
import { decodeExportRequest } from './proto'

export interface OtlpHttpHandlerDeps {
  ingest(appName: string, spans: RequestSpan[], childSpans: ChildSpan[]): Promise<void>
  appName?: string
  ingestAuth?: IngestAuthenticator
  additionalRedactedQueryParams?: string[]
}

function parseExportRequest(raw: Buffer, isProtobuf: boolean): OtlpExportTraceServiceRequest {
  if (isProtobuf) return decodeExportRequest(raw)
  assertDecodableJsonSize(raw)
  return validateOtlpExportRequest(JSON.parse(raw.toString('utf8')))
}

function rejectionMessage(error: unknown): string {
  return error instanceof OtlpValidationError ? `invalid otlp export request: ${error.message}` : 'invalid otlp export request'
}

export function createOtlpHttpHandler(deps: OtlpHttpHandlerDeps): DynamicHandler {
  const fallbackAppName = deps.appName ?? 'otlp'
  return async (request, response, url) => {
    if (request.method !== 'POST' || url.pathname !== '/v1/traces') return false
    let boundAppName: string | undefined
    if (deps.ingestAuth !== undefined) {
      const identity = deps.ingestAuth.authenticate(request)
      if (identity === null) {
        sendJson(response, 401, { error: 'unauthorized' })
        return true
      }
      if (identity.appName !== '') boundAppName = identity.appName
    }
    const contentType = request.headers['content-type'] ?? ''
    const isProtobuf = contentType.includes('application/x-protobuf')
    const raw = await readRawBody(request)
    let exportRequest: OtlpExportTraceServiceRequest
    try {
      exportRequest = parseExportRequest(raw, isProtobuf)
    } catch (error) {
      sendJson(response, 400, { error: rejectionMessage(error) })
      return true
    }
    try {
      const groups = boundAppName === undefined ? groupExportRequestByAppName(exportRequest, fallbackAppName) : new Map([[boundAppName, exportRequest]])
      for (const [appName, grouped] of groups) {
        const { spans, childSpans } = exportRequestToSpans(grouped, deps.additionalRedactedQueryParams)
        await deps.ingest(appName, spans, childSpans)
      }
    } catch {
      if (!response.headersSent) sendJson(response, 500, { error: 'otlp ingest failed' })
      return true
    }
    if (isProtobuf) {
      response.writeHead(200, { 'content-type': 'application/x-protobuf' })
      response.end()
    } else {
      sendJson(response, 200, {})
    }
    return true
  }
}
