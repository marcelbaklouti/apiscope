import { AsyncLocalStorage } from 'node:async_hooks'
import {
  SpanBuffer,
  IDENTIFIER_MAX_LENGTH,
  buildActualPath,
  buildCapturedPayload,
  buildCapturedUrl,
  isAdapterEnabled,
  resolveCollectorUrl,
  newSpanId,
  newTraceId,
  parseTraceparent,
  type CapturedPayload,
  type ChildSpan,
  type RequestSpan,
  type RouteRegistryEntry
} from '@apiscope/core'
import { instrumentDatabases } from './db/index'
import { CollectorTransport } from './transport'

function readHeader(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name]
  if (value === undefined) return undefined
  return Array.isArray(value) ? value[0] : value
}

export interface SpanContext {
  traceId: string
  spanId: string
}

export interface AdapterRuntimeOptions {
  appName: string
  framework: string
  collectorUrl?: string
  capture?: 'none' | 'headers' | 'full'
  additionalRedactedHeaders?: string[]
  additionalRedactedQueryParams?: string[]
  ingestToken?: string
  allowInsecureTransport?: boolean
  enabled?: boolean
  transport?: CollectorTransport
}

export type AdapterOptions = Omit<AdapterRuntimeOptions, 'framework' | 'transport'> & {
  runtime?: AdapterRuntime
}

interface ActivePipeline {
  transport: CollectorTransport
  buffer: SpanBuffer
}

export class AdapterRuntime {
  readonly enabled: boolean
  private readonly pipeline: ActivePipeline | null
  private readonly storage = new AsyncLocalStorage<SpanContext>()
  private readonly capture: 'none' | 'headers' | 'full'
  private readonly additionalRedactedHeaders: string[]
  private readonly additionalRedactedQueryParams: string[]
  private started = false

  constructor(options: AdapterRuntimeOptions) {
    this.enabled = isAdapterEnabled(options.enabled)
    this.capture = options.capture ?? 'headers'
    this.additionalRedactedHeaders = options.additionalRedactedHeaders ?? []
    this.additionalRedactedQueryParams = options.additionalRedactedQueryParams ?? []
    this.pipeline = this.enabled ? AdapterRuntime.createPipeline(options) : null
  }

  private static createPipeline(options: AdapterRuntimeOptions): ActivePipeline {
    const transport =
      options.transport ??
      new CollectorTransport({
        collectorUrl: resolveCollectorUrl(options.collectorUrl, 'ws'),
        app: { name: options.appName, framework: options.framework, runtime: 'node', pid: process.pid },
        ...(options.ingestToken === undefined ? {} : { ingestToken: options.ingestToken }),
        ...(options.allowInsecureTransport === undefined ? {} : { allowInsecureTransport: options.allowInsecureTransport })
      })
    const buffer = new SpanBuffer({ onFlush: (batch) => transport.sendBatch(batch) })
    return { transport, buffer }
  }

  start(): void {
    if (this.pipeline === null || this.started) return
    this.started = true
    this.pipeline.transport.start()
    instrumentDatabases(this)
  }

  setRoutes(routes: RouteRegistryEntry[]): void {
    this.pipeline?.transport.setRoutes(routes)
  }

  recordSpan(span: RequestSpan): void {
    this.pipeline?.buffer.pushSpan(span)
  }

  recordChildSpan(childSpan: ChildSpan): void {
    this.pipeline?.buffer.pushChildSpan(childSpan)
  }

  capturePath(rawUrl: string): string {
    return buildActualPath(rawUrl, this.additionalRedactedQueryParams)
  }

  captureUrl(rawUrl: string): string {
    return buildCapturedUrl(rawUrl, this.additionalRedactedQueryParams)
  }

  newIds(): SpanContext {
    return { traceId: newTraceId(), spanId: newSpanId() }
  }

  openSpanContext(headers: Record<string, string | string[] | undefined>): {
    traceId: string
    parentSpanId?: string
    loadRunId?: string
  } {
    const traceparentHeader = readHeader(headers, 'traceparent')
    const inbound = traceparentHeader === undefined ? null : parseTraceparent(traceparentHeader)
    const loadRun = readHeader(headers, 'apiscope-load-run')
    const result: { traceId: string; parentSpanId?: string; loadRunId?: string } = {
      traceId: inbound === null ? newTraceId() : inbound.traceId
    }
    if (inbound !== null) result.parentSpanId = inbound.spanId
    if (loadRun !== undefined && loadRun.length <= IDENTIFIER_MAX_LENGTH) result.loadRunId = loadRun
    return result
  }

  runWithSpan<T>(context: SpanContext, fn: () => T): T {
    return this.storage.run(context, fn)
  }

  enterSpan(context: SpanContext): void {
    this.storage.enterWith(context)
  }

  currentSpan(): SpanContext | null {
    return this.storage.getStore() ?? null
  }

  get capturesBodies(): boolean {
    return this.capture === 'full'
  }

  capturePayload(headers: Record<string, string>, body: string | undefined): CapturedPayload | undefined {
    if (this.capture === 'none') return undefined
    const capturedBody = this.capture === 'full' ? body : undefined
    return buildCapturedPayload(headers, capturedBody, {
      additionalRedacted: this.additionalRedactedHeaders,
      additionalRedactedQueryParams: this.additionalRedactedQueryParams
    })
  }

  async shutdown(): Promise<void> {
    if (this.pipeline === null) return
    this.pipeline.buffer.stop()
    await this.pipeline.transport.stop()
  }
}

function definedEntries<T extends object>(source: T): Partial<T> {
  const result: Partial<T> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) (result as Record<string, unknown>)[key] = value
  }
  return result
}

export function createAdapterRuntime(framework: string, options: AdapterOptions): AdapterRuntime {
  if (options.runtime !== undefined && options.enabled !== false) return options.runtime
  return new AdapterRuntime({
    ...definedEntries({
      collectorUrl: options.collectorUrl,
      capture: options.capture,
      additionalRedactedHeaders: options.additionalRedactedHeaders,
      additionalRedactedQueryParams: options.additionalRedactedQueryParams,
      ingestToken: options.ingestToken,
      allowInsecureTransport: options.allowInsecureTransport,
      enabled: options.enabled
    }),
    appName: options.appName,
    framework
  })
}
