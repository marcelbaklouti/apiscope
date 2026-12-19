import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { newSpanId, type SpanError } from '@apiscope/core'
import type { AdapterRuntime, SpanContext } from '@apiscope/adapter-node'
import { matchRoutePattern } from './scanner'
import { RequestErrorCorrelator } from './request-errors'

interface PendingRequest {
  context: SpanContext
  parentSpanId?: string
  loadRunId?: string
  startedAtWall: number
  startedAtHighRes: number
}

const internalPathPrefixes = ['/_next/', '/__nextjs', '/favicon.ico']

function isInternalPath(path: string): boolean {
  return internalPathPrefixes.some((prefix) => path.startsWith(prefix))
}

function pathnameOf(rawUrl: string): string {
  return rawUrl.split('?')[0] ?? '/'
}

export function subscribeHttpServer(
  runtime: AdapterRuntime,
  getPatterns: () => string[],
  errorCorrelator: RequestErrorCorrelator = new RequestErrorCorrelator()
): () => void {
  if (!runtime.enabled) return () => {}
  const pending = new WeakMap<IncomingMessage, PendingRequest>()

  const onStart = (message: unknown) => {
    try {
      const { request } = message as { request: IncomingMessage }
      const rawUrl = request.url ?? '/'
      if (isInternalPath(pathnameOf(rawUrl))) return
      const spanContext = runtime.openSpanContext(request.headers)
      const context = { traceId: spanContext.traceId, spanId: newSpanId() }
      pending.set(request, {
        context,
        startedAtWall: Date.now(),
        startedAtHighRes: performance.now(),
        ...(spanContext.parentSpanId === undefined ? {} : { parentSpanId: spanContext.parentSpanId }),
        ...(spanContext.loadRunId === undefined ? {} : { loadRunId: spanContext.loadRunId })
      })
      errorCorrelator.begin(context.spanId, request.method ?? 'GET', rawUrl)
      runtime.enterSpan(context)
    } catch {}
  }

  const onFinish = (message: unknown) => {
    try {
      const { request, response } = message as { request: IncomingMessage; response: ServerResponse }
      const entry = pending.get(request)
      if (entry === undefined) return
      pending.delete(request)
      const rawUrl = request.url ?? '/'
      const headers: Record<string, string> = {}
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined) continue
        headers[name] = Array.isArray(value) ? value.join(', ') : value
      }
      const requestPayload = runtime.capturePayload(headers, undefined)
      const statusCode = response.statusCode
      const duration = performance.now() - entry.startedAtHighRes
      const routePattern = matchRoutePattern(getPatterns(), pathnameOf(rawUrl))
      const actualPath = runtime.capturePath(rawUrl)
      errorCorrelator.finish(entry.context.spanId, statusCode, (spanError: SpanError | undefined) => {
        runtime.recordSpan({
          id: entry.context.spanId,
          traceId: entry.context.traceId,
          method: request.method ?? 'GET',
          routePattern,
          actualPath,
          statusCode,
          timing: { start: entry.startedAtWall, ttfb: null, duration },
          framework: 'next',
          runtime: 'node',
          ...(entry.parentSpanId === undefined ? {} : { parentSpanId: entry.parentSpanId }),
          ...(entry.loadRunId === undefined ? {} : { loadRunId: entry.loadRunId }),
          ...(spanError === undefined ? {} : { error: spanError }),
          ...(requestPayload === undefined ? {} : { request: requestPayload })
        })
      })
    } catch {}
  }

  subscribe('http.server.request.start', onStart)
  subscribe('http.server.response.finish', onFinish)
  return () => {
    unsubscribe('http.server.request.start', onStart)
    unsubscribe('http.server.response.finish', onFinish)
  }
}
