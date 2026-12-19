import { credentials, loadPackageDefinition, Metadata, status, type ServiceClientConstructor } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { spansToExportRequest } from '../src/otlp/mapping'
import { encodeExportRequest, loadTraceProtoRoot } from '../src/otlp/proto'
import { createOtlpGrpcServer, type OtlpGrpcServer } from '../src/otlp/receiver-grpc'
import { createOtlpHttpHandler } from '../src/otlp/receiver-http'

type IngestCall = { appName: string; spans: RequestSpan[]; childSpans: ChildSpan[] }

const validRequest = spansToExportRequest(
  [
    {
      id: 'aaaaaaaaaaaaaaaa',
      traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      method: 'GET',
      routePattern: '/ok',
      actualPath: '/ok',
      statusCode: 200,
      timing: { start: 1_700_000_000_000, ttfb: null, duration: 7 },
      framework: 'otlp',
      runtime: 'node'
    }
  ],
  [],
  { serviceName: 'svc' }
)

describe('otlp http receiver with malformed input', () => {
  let server: Server | undefined
  let ingestCalls: IngestCall[] = []

  afterEach(async () => {
    const running = server
    server = undefined
    ingestCalls = []
    if (running !== undefined) await new Promise<void>((resolve) => running.close(() => resolve()))
  })

  async function startReceiver(ingest?: (appName: string, spans: RequestSpan[], childSpans: ChildSpan[]) => Promise<void>): Promise<number> {
    const handler = createOtlpHttpHandler({
      ingest:
        ingest ??
        (async (appName, spans, childSpans) => {
          ingestCalls.push({ appName, spans, childSpans })
        })
    })
    const httpServer = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      void Promise.resolve(handler(request, response, url)).then((handled) => {
        if (!handled) {
          response.writeHead(404)
          response.end()
        }
      })
    })
    server = httpServer
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const address = httpServer.address()
    if (address === null || typeof address === 'string') throw new Error('no address')
    return address.port
  }

  async function post(port: number, body: string | Uint8Array, contentType: string): Promise<{ status: number; body: string }> {
    const response = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { 'content-type': contentType }, body: body as BodyInit })
    return { status: response.status, body: await response.text() }
  }

  it.each([
    ['an empty object', '{}'],
    ['an object resourceSpans', '{"resourceSpans":{}}'],
    ['a null resourceSpans entry', '{"resourceSpans":[null]}'],
    ['a json null', 'null'],
    ['a json array', '[]'],
    ['invalid json', '{"resourceSpans":'],
    ['a malformed timestamp', JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 'b'.repeat(32), spanId: 'a'.repeat(16), startTimeUnixNano: 'soon' }] }] }] })],
    ['a non-hex trace id', JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 'z'.repeat(32), spanId: 'a'.repeat(16) }] }] }] })]
  ])('answers 400 for %s json and keeps serving', async (_label, body) => {
    const port = await startReceiver()
    const rejected = await post(port, body, 'application/json')
    expect(rejected.status).toBe(400)
    expect(JSON.parse(rejected.body)).toMatchObject({ error: expect.stringContaining('invalid otlp export request') })
    const accepted = await post(port, JSON.stringify(validRequest), 'application/json')
    expect(accepted.status).toBe(200)
    expect(ingestCalls).toHaveLength(1)
  })

  it('answers 400 for protobuf garbage and keeps serving', async () => {
    const port = await startReceiver()
    const rejected = await post(port, Uint8Array.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f, 0x01]), 'application/x-protobuf')
    expect(rejected.status).toBe(400)
    const accepted = await post(port, encodeExportRequest(validRequest), 'application/x-protobuf')
    expect(accepted.status).toBe(200)
  })

  it('answers 400 for protobuf with a wrongly sized trace id', async () => {
    const port = await startReceiver()
    const requestType = loadTraceProtoRoot().lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest')
    const encoded = requestType
      .encode(requestType.create({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: Buffer.from([1, 2, 3]), spanId: Buffer.alloc(8, 1) }] }] }] }))
      .finish()
    expect((await post(port, encoded, 'application/x-protobuf')).status).toBe(400)
    expect(ingestCalls).toHaveLength(0)
  })

  it('accepts protobuf whose resource and scope are absent', async () => {
    const port = await startReceiver()
    const requestType = loadTraceProtoRoot().lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest')
    const encoded = requestType
      .encode(
        requestType.create({
          resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: Buffer.alloc(16, 0xbb), spanId: Buffer.alloc(8, 0xaa), kind: 2, name: 'GET /bare' }] }] }]
        })
      )
      .finish()
    expect((await post(port, encoded, 'application/x-protobuf')).status).toBe(200)
    expect(ingestCalls[0]?.appName).toBe('otlp')
    expect(ingestCalls[0]?.spans[0]?.actualPath).toBe('GET /bare')
  })

  it('answers 500 instead of crashing when the store fails', async () => {
    const port = await startReceiver(async () => {
      throw new Error('store unavailable')
    })
    const failed = await post(port, JSON.stringify(validRequest), 'application/json')
    expect(failed.status).toBe(500)
    expect(failed.body).not.toContain('store unavailable')
  })
})

interface TraceServiceClient {
  Export: (request: unknown, metadata: Metadata, callback: (error: (Error & { code?: number }) | null) => void) => void
  close: () => void
}

function traceServiceClient(target: string): TraceServiceClient {
  const protoRoot = join(__dirname, '..', 'proto')
  const definition = loadSync(join(protoRoot, 'opentelemetry', 'proto', 'collector', 'trace', 'v1', 'trace_service.proto'), {
    keepCase: false,
    longs: String,
    enums: Number,
    defaults: true,
    oneofs: true,
    includeDirs: [protoRoot]
  })
  const loaded = loadPackageDefinition(definition) as unknown as {
    opentelemetry: { proto: { collector: { trace: { v1: { TraceService: ServiceClientConstructor } } } } }
  }
  const Client = loaded.opentelemetry.proto.collector.trace.v1.TraceService
  return new Client(target, credentials.createInsecure()) as unknown as TraceServiceClient
}

function exportOnce(client: TraceServiceClient, request: unknown): Promise<(Error & { code?: number }) | null> {
  return new Promise((resolve) => client.Export(request, new Metadata(), (error) => resolve(error)))
}

describe('otlp grpc receiver with malformed input', () => {
  let grpcServer: OtlpGrpcServer | undefined
  let client: TraceServiceClient | undefined

  afterEach(async () => {
    client?.close()
    client = undefined
    await grpcServer?.stop()
    grpcServer = undefined
  })

  async function startReceiver(ingest: (appName: string, spans: RequestSpan[], childSpans: ChildSpan[]) => Promise<void>): Promise<TraceServiceClient> {
    grpcServer = createOtlpGrpcServer({ host: '127.0.0.1', port: 0, ingest })
    const port = await grpcServer.start()
    client = traceServiceClient(`127.0.0.1:${port}`)
    return client
  }

  const wellFormedSpan = {
    traceId: Buffer.alloc(16, 0xbb),
    spanId: Buffer.alloc(8, 0xaa),
    name: 'GET /grpc',
    kind: 2,
    startTimeUnixNano: '1700000000000000000',
    endTimeUnixNano: '1700000000006000000'
  }

  it('answers INTERNAL instead of crashing when the store fails', async () => {
    const traceClient = await startReceiver(async () => {
      throw new Error('store unavailable')
    })
    const error = await exportOnce(traceClient, { resourceSpans: [{ scopeSpans: [{ spans: [wellFormedSpan] }] }] })
    expect(error?.code).toBe(status.INTERNAL)
    expect(error?.message).not.toContain('store unavailable')
  })

  it('answers INVALID_ARGUMENT for a wrongly sized span id and keeps serving', async () => {
    const ingestCalls: IngestCall[] = []
    const traceClient = await startReceiver(async (appName, spans, childSpans) => {
      ingestCalls.push({ appName, spans, childSpans })
    })
    const error = await exportOnce(traceClient, { resourceSpans: [{ scopeSpans: [{ spans: [{ ...wellFormedSpan, spanId: Buffer.from([1]) }] }] }] })
    expect(error?.code).toBe(status.INVALID_ARGUMENT)
    expect(ingestCalls).toHaveLength(0)
    expect(await exportOnce(traceClient, { resourceSpans: [{ scopeSpans: [{ spans: [wellFormedSpan] }] }] })).toBeNull()
    expect(ingestCalls).toHaveLength(1)
  })

  it('accepts a request whose resource and scope are absent', async () => {
    const ingestCalls: IngestCall[] = []
    const traceClient = await startReceiver(async (appName, spans, childSpans) => {
      ingestCalls.push({ appName, spans, childSpans })
    })
    expect(await exportOnce(traceClient, { resourceSpans: [{ scopeSpans: [{ spans: [wellFormedSpan] }] }] })).toBeNull()
    expect(ingestCalls[0]?.appName).toBe('otlp')
    expect(ingestCalls[0]?.spans[0]?.actualPath).toBe('GET /grpc')
  })
})
