import type { Context, Hono, MiddlewareHandler } from 'hono'
import { matchedRoutes } from 'hono/route'
import {
  SpanBuffer,
  IDENTIFIER_MAX_LENGTH,
  buildActualPath,
  buildCapturedPayload,
  isAdapterEnabled,
  newSpanId,
  newTraceId,
  parseTraceparent,
  resolveCollectorUrl,
  errorForResponse,
  toSpanError,
  type CapturedPayload,
  type RequestSpan,
  type RouteRegistryEntry,
  type Runtime,
  type SpanBatchPayload,
  type SpanError
} from '@apiscope/core'
import { HttpCollectorTransport } from './transport'

export interface HonoAdapterOptions {
  appName: string
  collectorUrl?: string
  capture?: 'none' | 'headers' | 'full'
  additionalRedactedHeaders?: string[]
  additionalRedactedQueryParams?: string[]
  mode?: 'batch' | 'immediate'
  ingestToken?: string
  allowInsecureTransport?: boolean
  enabled?: boolean
  transport?: HttpCollectorTransport
}

export interface HonoAdapterHandle {
  readonly enabled: boolean
  shutdown(): Promise<void>
}

const disabledHandle: HonoAdapterHandle = { enabled: false, shutdown: async () => {} }

export function detectRuntime(): Runtime {
  const globals = globalThis as { Bun?: unknown; Deno?: unknown; navigator?: { userAgent?: string } }
  if (globals.Bun !== undefined) return 'bun'
  if (globals.Deno !== undefined) return 'deno'
  if (globals.navigator?.userAgent === 'Cloudflare-Workers') return 'edge'
  return 'node'
}

function routesFromApp(app: Hono): RouteRegistryEntry[] {
  const seen = new Set<string>()
  const entries: RouteRegistryEntry[] = []
  for (const route of app.routes) {
    if (route.method === 'ALL') continue
    const key = `${route.method} ${route.path}`
    if (seen.has(key)) continue
    seen.add(key)
    entries.push({ method: route.method, pattern: route.path })
  }
  return entries
}

const wildcardRoutePaths = new Set(['', '*', '/*'])

function resolveRoutePattern(c: Context): string | null {
  const matched = matchedRoutes(c)
  for (let index = matched.length - 1; index >= 0; index--) {
    const route = matched[index]
    if (route !== undefined && route.method !== 'ALL' && !wildcardRoutePaths.has(route.path)) return route.path
  }
  for (let index = matched.length - 1; index >= 0; index--) {
    const route = matched[index]
    if (route !== undefined && !wildcardRoutePaths.has(route.path)) return route.path
  }
  return null
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {}
  headers.forEach((value, name) => {
    record[name] = value
  })
  return record
}

function openSpanContext(headers: Headers): { traceId: string; parentSpanId?: string; loadRunId?: string } {
  const traceparentHeader = headers.get('traceparent')
  const inbound = traceparentHeader === null ? null : parseTraceparent(traceparentHeader)
  const loadRun = headers.get('apiscope-load-run')
  const result: { traceId: string; parentSpanId?: string; loadRunId?: string } = {
    traceId: inbound === null ? newTraceId() : inbound.traceId
  }
  if (inbound !== null) result.parentSpanId = inbound.spanId
  if (loadRun !== null && loadRun.length <= IDENTIFIER_MAX_LENGTH) result.loadRunId = loadRun
  return result
}

function executionContextOf(c: Context): { waitUntil(promise: Promise<unknown>): void } | null {
  try {
    return c.executionCtx ?? null
  } catch {
    return null
  }
}

function requestPathOf(rawUrl: string, additionalRedactedQueryParams: string[]): string {
  try {
    const url = new URL(rawUrl)
    return buildActualPath(`${url.pathname}${url.search}`, additionalRedactedQueryParams)
  } catch {
    return buildActualPath(rawUrl, additionalRedactedQueryParams)
  }
}

export function apiscopeHono(app: Hono, options: HonoAdapterOptions): HonoAdapterHandle {
  try {
    if (!isAdapterEnabled(options.enabled)) return disabledHandle
  } catch {
    return disabledHandle
  }
  const runtime = detectRuntime()
  const capture = options.capture ?? 'headers'
  const additionalRedactedQueryParams = options.additionalRedactedQueryParams ?? []
  const transport =
    options.transport ??
    new HttpCollectorTransport({
      collectorUrl: resolveCollectorUrl(options.collectorUrl, 'http'),
      app: { name: options.appName, framework: 'hono', runtime },
      ...(options.ingestToken === undefined ? {} : { ingestToken: options.ingestToken }),
      ...(options.allowInsecureTransport === undefined ? {} : { allowInsecureTransport: options.allowInsecureTransport })
    })
  const buffer = new SpanBuffer({ onFlush: (batch: SpanBatchPayload) => void transport.sendBatch(batch) })

  const capturePayload = (headers: Record<string, string>): CapturedPayload | undefined => {
    if (capture === 'none') return undefined
    return buildCapturedPayload(headers, undefined, {
      additionalRedacted: options.additionalRedactedHeaders ?? [],
      additionalRedactedQueryParams
    })
  }

  const middleware: MiddlewareHandler = async (c, next) => {
    let handshakeWork: Promise<void> | null = null
    let deliveryWork: Promise<void> | null = null
    const executionContext = executionContextOf(c)
    const mode = options.mode ?? (executionContext === null ? 'batch' : 'immediate')
    try {
      handshakeWork = transport.ensureHandshake(routesFromApp(app))
    } catch {}
    const startedAtWall = Date.now()
    const startedAtHighRes = performance.now()
    let thrownError: SpanError | undefined
    try {
      await next()
    } catch (error) {
      thrownError = toSpanError(error)
      throw error
    } finally {
      try {
        const statusCode = thrownError !== undefined ? 500 : (c.res?.status ?? 500)
        const handledError = thrownError ?? (c.error === undefined ? undefined : toSpanError(c.error))
        const spanError = errorForResponse(statusCode, handledError)
        const path = requestPathOf(c.req.url, additionalRedactedQueryParams)
        const requestPayload = capturePayload(headersToRecord(c.req.raw.headers))
        const spanContext = openSpanContext(c.req.raw.headers)
        const routePattern = resolveRoutePattern(c)
        const span: RequestSpan = {
          id: newSpanId(),
          traceId: spanContext.traceId,
          method: c.req.method,
          routePattern,
          actualPath: path,
          statusCode,
          timing: { start: startedAtWall, ttfb: null, duration: performance.now() - startedAtHighRes },
          framework: 'hono',
          runtime,
          ...(spanContext.parentSpanId === undefined ? {} : { parentSpanId: spanContext.parentSpanId }),
          ...(spanContext.loadRunId === undefined ? {} : { loadRunId: spanContext.loadRunId }),
          ...(spanError === undefined ? {} : { error: spanError }),
          ...(requestPayload === undefined ? {} : { request: requestPayload })
        }
        if (mode === 'immediate') {
          deliveryWork = transport.sendBatch({ spans: [span], childSpans: [], droppedCount: 0 })
        } else {
          buffer.pushSpan(span)
        }
        if (executionContext !== null) {
          if (handshakeWork !== null) executionContext.waitUntil(handshakeWork)
          if (deliveryWork !== null) executionContext.waitUntil(deliveryWork)
        }
      } catch {}
    }
  }

  app.use('*', middleware)

  return {
    enabled: true,
    async shutdown(): Promise<void> {
      let lastSend: Promise<void> = Promise.resolve()
      const originalSend = transport.sendBatch.bind(transport)
      transport.sendBatch = async (batch) => {
        lastSend = originalSend(batch)
        await lastSend
      }
      buffer.stop()
      transport.sendBatch = originalSend
      await lastSend
    }
  }
}
