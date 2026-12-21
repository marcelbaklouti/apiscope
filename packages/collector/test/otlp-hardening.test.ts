import { connect, type ClientHttp2Session } from 'node:http2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTokenIngestAuthenticator } from '../src/auth/ingest-auth'
import { createCollector, type Collector } from '../src/index'
import { MAX_ATTRIBUTES_PER_LIST, MAX_SPANS } from '../src/otlp/limits'
import { exportRequestToSpans, validateOtlpExportRequest, type OtlpKeyValue } from '../src/otlp/mapping'
import { decodeExportRequest, encodeExportRequest } from '../src/otlp/proto'

const traceId = 'b'.repeat(32)
const exportPath = '/opentelemetry.proto.collector.trace.v1.TraceService/Export'

let collector: Collector | undefined
let session: ClientHttp2Session | undefined

afterEach(async () => {
  session?.destroy()
  session = undefined
  await collector?.close()
  collector = undefined
})

function text(key: string, value: string): OtlpKeyValue {
  return { key, value: { stringValue: value } }
}

function exportOf(kind: number, name: string, attributes: OtlpKeyValue[]) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [text('service.name', 'shop')] },
        scopeSpans: [
          {
            scope: { name: 'test' },
            spans: [
              { traceId, spanId: 'a'.repeat(16), name, kind, startTimeUnixNano: '1700000000000000000', endTimeUnixNano: '1700000000005000000', attributes }
            ]
          }
        ]
      }
    ]
  }
}

function lengthPrefixed(tag: number, content: Buffer): Buffer {
  const lengthBytes: number[] = []
  let remaining = content.length
  do {
    lengthBytes.push((remaining & 0x7f) | (remaining > 0x7f ? 0x80 : 0))
    remaining >>>= 7
  } while (remaining > 0)
  return Buffer.concat([Buffer.from([tag, ...lengthBytes]), content])
}

function requestWithEmptySpans(count: number): Buffer {
  return lengthPrefixed(0x0a, lengthPrefixed(0x12, Buffer.alloc(count * 2, Buffer.from([0x12, 0x00]))))
}

function grpcFrame(message: Buffer): Buffer {
  const header = Buffer.alloc(5)
  header.writeUInt32BE(message.length, 1)
  return Buffer.concat([header, message])
}

async function startGrpcCollector(options: { maxBodyBytes?: number; token?: string } = {}): Promise<number> {
  collector = createCollector({
    dbPath: ':memory:',
    port: 0,
    ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
    ...(options.token === undefined ? {} : { ingestAuth: createTokenIngestAuthenticator([{ appName: 'shop', token: options.token }]) }),
    otlpIngest: { grpc: true, grpcPort: 0 }
  })
  await collector.listen()
  return collector.otlpGrpcPort!
}

function openExportStream(port: number, headers: Record<string, string> = {}) {
  session = connect(`http://127.0.0.1:${port}`)
  const stream = session.request({ ':method': 'POST', ':path': exportPath, 'content-type': 'application/grpc', te: 'trailers', ...headers }, { endStream: false })
  stream.on('error', () => {})
  const grpcStatus = new Promise<string>((resolve) => {
    const report = (received: Record<string, unknown>): void => {
      if (received['grpc-status'] !== undefined) resolve(String(received['grpc-status']))
    }
    stream.on('response', report)
    stream.on('trailers', report)
  })
  stream.resume()
  return { stream, grpcStatus }
}

describe('otlp url redaction', () => {
  it.each([
    ['http.target', '/reset?token=secret-value&page=2', '/reset?token=[redacted]&page=2'],
    ['http.url', 'https://shop.example/callback?code=secret-value', '/callback?code=[redacted]'],
    ['url.path', '/login?access_token=secret-value', '/login?access_token=[redacted]']
  ])('redacts secrets in %s of a server span', (key, value, expected) => {
    expect(exportRequestToSpans(exportOf(2, 'GET', [text(key, value)])).spans[0]?.actualPath).toBe(expected)
  })

  it('redacts secrets and credentials in the url of a client span', () => {
    const { childSpans } = exportRequestToSpans(exportOf(3, 'GET', [text('url.full', 'https://user:pass@api.example/v1?key=secret-value&q=1')]))
    expect(childSpans[0]?.kind === 'fetch' && childSpans[0].url).toBe('https://api.example/v1?key=[redacted]&q=1')
  })

  it('redacts secrets in span names and routes that stand in for a url', () => {
    const server = exportRequestToSpans(exportOf(2, 'GET /reset?token=secret-value', [text('http.route', '/reset?token=secret-value')]))
    expect(server.spans[0]).toMatchObject({ actualPath: 'GET /reset?token=[redacted]', routePattern: '/reset?token=[redacted]' })
    const client = exportRequestToSpans(exportOf(3, 'GET https://user:pass@api.example/?key=secret-value', []))
    expect(JSON.stringify(client.childSpans)).not.toMatch(/secret-value|user:pass/)
  })

  it('caps the path length', () => {
    const { spans } = exportRequestToSpans(exportOf(2, 'GET', [text('http.target', `/${'p'.repeat(100_000)}`)]))
    expect(spans[0]?.actualPath.length).toBeLessThanOrEqual(2048)
  })

  it('replaces status codes outside the http range instead of storing them', () => {
    const attributes = [{ key: 'http.response.status_code', value: { intValue: '70000' } }]
    expect(exportRequestToSpans(exportOf(2, 'GET', attributes)).spans[0]?.statusCode).toBe(0)
    expect(exportRequestToSpans(exportOf(3, 'GET', attributes)).childSpans[0]).toMatchObject({ statusCode: null })
  })

  it('applies the configured parameter names to spans received over http', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, otlpIngest: { http: true, additionalRedactedQueryParams: ['customer_ref'] } })
    const { port } = await collector.listen()
    const response = await fetch(`http://127.0.0.1:${port}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(exportOf(2, 'GET', [text('http.target', '/orders?customer_ref=42&token=secret-value')]))
    })
    expect(response.status).toBe(200)
    expect((await collector.store.recentSpans(1))[0]?.actualPath).toBe('/orders?customer_ref=[redacted]&token=[redacted]')
  })
})

describe('otlp request limits', () => {
  it('stops reading a protobuf request at the span limit', () => {
    const startedAt = performance.now()
    expect(() => decodeExportRequest(requestWithEmptySpans(4_000_000))).toThrow(`spans must have at most ${MAX_SPANS} entries per request`)
    expect(performance.now() - startedAt).toBeLessThan(1000)
  })

  it('limits the spans of a json request', () => {
    const spans = Array.from({ length: MAX_SPANS + 1 }, () => ({}))
    expect(() => validateOtlpExportRequest({ resourceSpans: [{ scopeSpans: [{ spans }] }] })).toThrow(/spans must have at most/)
  })

  it('keeps the first attributes of a span with too many', () => {
    const attributes = Array.from({ length: MAX_ATTRIBUTES_PER_LIST + 500 }, (unused, index) => text(`key-${index}`, 'v'))
    const request = exportOf(2, 'GET', attributes)
    for (const decoded of [decodeExportRequest(encodeExportRequest(request)), validateOtlpExportRequest(request)]) {
      expect(decoded.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes).toHaveLength(MAX_ATTRIBUTES_PER_LIST)
    }
  })

  it('reads every supported field of a protobuf request', () => {
    const request = exportOf(2, 'GET /x', [
      text('text', 'é'),
      { key: 'negative', value: { intValue: '-9007199254740993' } },
      { key: 'flag', value: { boolValue: true } },
      { key: 'ratio', value: { doubleValue: 0.25 } }
    ])
    const span = { ...request.resourceSpans[0]!.scopeSpans[0]!.spans[0]!, parentSpanId: 'c'.repeat(16), status: { code: 2, message: 'boom' } }
    const complete = {
      resourceSpans: [{ resource: request.resourceSpans[0]!.resource, scopeSpans: [{ scope: { name: 'test', version: '1' }, spans: [span] }] }]
    }
    expect(decodeExportRequest(encodeExportRequest(complete))).toEqual(complete)
  })

  it('answers 400 to a protobuf body made of empty spans', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0, otlpIngest: { http: true } })
    const { port } = await collector.listen()
    const response = await fetch(`http://127.0.0.1:${port}/v1/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-protobuf' },
      body: new Uint8Array(requestWithEmptySpans(4_000_000))
    })
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('spans must have at most')
  })
})

describe('otlp grpc admission', () => {
  it('rejects a call without a token before any message arrives', async () => {
    const port = await startGrpcCollector({ token: 'shop-token' })
    const { grpcStatus } = openExportStream(port)
    await expect(Promise.race([grpcStatus, new Promise((resolve) => setTimeout(() => resolve('waiting for the message'), 2000))])).resolves.toBe('16')
  })

  it('still accepts a call with a token', async () => {
    const port = await startGrpcCollector({ token: 'shop-token' })
    const { stream, grpcStatus } = openExportStream(port, { authorization: 'Bearer shop-token' })
    stream.end(grpcFrame(Buffer.from(encodeExportRequest(exportOf(2, 'GET', [text('url.path', '/grpc')])))))
    await expect(grpcStatus).resolves.toBe('0')
    await vi.waitFor(async () => expect((await collector!.store.recentSpans(1))[0]?.actualPath).toBe('/grpc'))
  })

  it('answers invalid argument to a message made of empty spans', async () => {
    const port = await startGrpcCollector()
    const { stream, grpcStatus } = openExportStream(port)
    stream.end(grpcFrame(requestWithEmptySpans(1_000_000)))
    await expect(grpcStatus).resolves.toBe('3')
  })

  it('applies the configured body limit to grpc messages', async () => {
    const port = await startGrpcCollector({ maxBodyBytes: 100_000 })
    const { stream, grpcStatus } = openExportStream(port)
    stream.end(grpcFrame(Buffer.alloc(200_000)))
    await expect(grpcStatus).resolves.toBe('8')
  })

  it('announces a limit on concurrent streams', async () => {
    const port = await startGrpcCollector()
    session = connect(`http://127.0.0.1:${port}`)
    const settings = await new Promise<{ maxConcurrentStreams?: number }>((resolve) => session!.once('remoteSettings', resolve))
    expect(settings.maxConcurrentStreams).toBe(100)
  })
})
