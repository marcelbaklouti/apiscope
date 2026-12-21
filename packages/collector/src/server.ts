import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AdvisorConfigInput } from '@apiscope/advisor'
import type { DashboardAuthenticator } from './auth/dashboard-auth'
import type { IngestAuthenticator } from './auth/ingest-auth'
import type { LiveTransport } from './live/live-transport'
import type { SharedState } from './live/shared-state'
import type { OtlpExportConfig } from './otlp/exporter'
import { securityHeaders, type RequestGuard } from './request-guard'
import type { Sampler } from './sampling/sampler'
import type { SpanStore } from './store-interface'

export interface TlsOptions {
  key: string
  cert: string
  ca?: string
  requestCert?: boolean
}

export interface OtlpIngestOptions {
  http?: boolean
  grpc?: boolean
  grpcPort?: number
  appName?: string
  additionalRedactedQueryParams?: string[]
}

export interface CollectorOptions {
  dbPath: string
  host?: string
  port?: number
  retentionRows?: number
  dashboardDir?: string
  meta?: unknown
  store?: SpanStore
  ingestAuth?: IngestAuthenticator
  dashboardAuth?: DashboardAuthenticator
  sampler?: Sampler
  hub?: LiveTransport
  tls?: TlsOptions
  allowInsecure?: boolean
  otlpExport?: OtlpExportConfig
  otlpIngest?: OtlpIngestOptions
  advisor?: AdvisorConfigInput
  allowedHosts?: string[]
  maxBodyBytes?: number
  load?: LoadRunPolicyInput
  sharedState?: SharedState
  metricsToken?: string
  tlsTerminatedUpstream?: boolean
}

export interface LoadRunPolicyInput {
  allowRemoteHosts?: string[]
  maxWorkers?: number
  maxRps?: number
  maxConcurrency?: number
  maxDurationMs?: number
  maxTargets?: number
}

export type RouteHandler = (request: IncomingMessage, response: ServerResponse, url: URL) => void | Promise<void>

export type DynamicHandler = (request: IncomingMessage, response: ServerResponse, url: URL) => boolean | Promise<boolean>

export function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(statusCode, { 'content-type': 'application/json' })
  response.end(payload)
}

export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024

export class BodyTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`request body exceeds ${limitBytes} bytes`)
  }
}

export class MalformedRequestError extends Error {}

const bodyLimitByRequest = new WeakMap<IncomingMessage, number>()

export function setBodyLimit(request: IncomingMessage, limitBytes: number): void {
  bodyLimitByRequest.set(request, limitBytes)
}

export async function readRawBody(request: IncomingMessage, limitBytes?: number): Promise<Buffer> {
  const effectiveLimit = limitBytes ?? bodyLimitByRequest.get(request) ?? DEFAULT_MAX_BODY_BYTES
  const declaredLength = Number(request.headers['content-length'] ?? '0')
  if (Number.isFinite(declaredLength) && declaredLength > effectiveLimit) throw new BodyTooLargeError(effectiveLimit)
  const chunks: Buffer[] = []
  let receivedBytes = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    receivedBytes += buffer.length
    if (receivedBytes > effectiveLimit) throw new BodyTooLargeError(effectiveLimit)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

export async function readBody(request: IncomingMessage, limitBytes?: number): Promise<string> {
  return (await readRawBody(request, limitBytes)).toString('utf8')
}

export function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new MalformedRequestError('malformed percent-encoding in path')
  }
}

function parseRequestUrl(rawUrl: string | undefined): URL | null {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost')
  } catch {
    return null
  }
}

function sendError(response: ServerResponse, error: unknown): void {
  if (response.headersSent) {
    response.destroy()
    return
  }
  if (error instanceof BodyTooLargeError) {
    response.setHeader('connection', 'close')
    sendJson(response, 413, { error: error.message })
    return
  }
  if (error instanceof MalformedRequestError) {
    sendJson(response, 400, { error: error.message })
    return
  }
  sendJson(response, 500, { error: 'internal' })
}

export interface RequestListenerOptions {
  guard?: RequestGuard
  maxBodyBytes?: number
}

export function createRequestListener(
  routes: Map<string, RouteHandler>,
  dynamicHandlers: DynamicHandler[] = [],
  listenerOptions: RequestListenerOptions = {}
): RequestListener {
  return async (request, response) => {
    try {
      for (const [name, value] of Object.entries(securityHeaders)) response.setHeader(name, value)
      if (listenerOptions.maxBodyBytes !== undefined) setBodyLimit(request, listenerOptions.maxBodyBytes)
      const url = parseRequestUrl(request.url)
      if (url === null) {
        sendJson(response, 400, { error: 'malformed request target' })
        return
      }
      const verdict = listenerOptions.guard?.checkRequest(request, url.pathname) ?? { allowed: true }
      if (!verdict.allowed) {
        sendJson(response, verdict.statusCode, { error: verdict.error })
        return
      }
      const handler = routes.get(`${request.method} ${url.pathname}`)
      if (handler) {
        await handler(request, response, url)
        return
      }
      for (const dynamicHandler of dynamicHandlers) {
        if (await dynamicHandler(request, response, url)) return
      }
      sendJson(response, 404, { error: 'not-found' })
    } catch (error) {
      sendError(response, error)
    }
  }
}

export function createHttpServer(
  routes: Map<string, RouteHandler>,
  dynamicHandlers: DynamicHandler[] = [],
  tls?: TlsOptions,
  listenerOptions: RequestListenerOptions = {}
): Server {
  const requestListener = createRequestListener(routes, dynamicHandlers, listenerOptions)
  if (tls === undefined) return createServer(requestListener)
  return createHttpsServer(
    {
      key: tls.key,
      cert: tls.cert,
      ...(tls.ca === undefined ? {} : { ca: tls.ca }),
      requestCert: tls.requestCert ?? false,
      rejectUnauthorized: tls.requestCert ?? false
    },
    requestListener
  )
}
