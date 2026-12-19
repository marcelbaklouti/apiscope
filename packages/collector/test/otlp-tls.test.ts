import { credentials, loadPackageDefinition, Metadata, status, type ChannelCredentials, type ServiceClientConstructor } from '@grpc/grpc-js'
import { loadSync } from '@grpc/proto-loader'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ChildSpan, RequestSpan } from '@apiscope/core'
import { createOtlpExporter } from '../src/otlp/exporter'
import { createOtlpGrpcServer, type OtlpGrpcServer } from '../src/otlp/receiver-grpc'

interface PemPair {
  key: string
  cert: string
}

let workDirectory = ''

function opensslAvailable(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function generateAuthority(name: string): PemPair & { keyPath: string; certPath: string } {
  const keyPath = join(workDirectory, `${name}.key`)
  const certPath = join(workDirectory, `${name}.crt`)
  execFileSync('openssl', ['genrsa', '-out', keyPath, '2048'], { stdio: 'pipe' })
  execFileSync('openssl', ['req', '-x509', '-new', '-nodes', '-key', keyPath, '-sha256', '-days', '2', '-out', certPath, '-subj', `/CN=${name}`], {
    stdio: 'pipe'
  })
  return { keyPath, certPath, key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') }
}

function generateLeaf(name: string, authority: { keyPath: string; certPath: string }, subjectAltName?: string): PemPair {
  const keyPath = join(workDirectory, `${name}.key`)
  const csrPath = join(workDirectory, `${name}.csr`)
  const certPath = join(workDirectory, `${name}.crt`)
  execFileSync('openssl', ['genrsa', '-out', keyPath, '2048'], { stdio: 'pipe' })
  execFileSync('openssl', ['req', '-new', '-key', keyPath, '-out', csrPath, '-subj', `/CN=${name}`], { stdio: 'pipe' })
  const signingArguments = ['x509', '-req', '-in', csrPath, '-CA', authority.certPath, '-CAkey', authority.keyPath, '-CAcreateserial', '-out', certPath, '-days', '2', '-sha256']
  if (subjectAltName !== undefined) {
    const extensionPath = join(workDirectory, `${name}.ext`)
    writeFileSync(extensionPath, `subjectAltName=${subjectAltName}\n`)
    signingArguments.push('-extfile', extensionPath)
  }
  execFileSync('openssl', signingArguments, { stdio: 'pipe' })
  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') }
}

interface TraceServiceClient {
  Export: (request: unknown, metadata: Metadata, callback: (error: (Error & { code?: number }) | null) => void) => void
  close: () => void
}

function traceServiceClient(target: string, channelCredentials: ChannelCredentials): TraceServiceClient {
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
  return new Client(target, channelCredentials, { 'grpc.initial_reconnect_backoff_ms': 50 }) as unknown as TraceServiceClient
}

function sampleExportRequest() {
  const startMillis = 1_700_000_000_000
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'tls-service' } }] },
        scopeSpans: [
          {
            scope: { name: 'test' },
            spans: [
              {
                traceId: Buffer.from('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'hex'),
                spanId: Buffer.from('aaaaaaaaaaaaaaaa', 'hex'),
                name: 'GET /tls',
                kind: 2,
                startTimeUnixNano: String(BigInt(startMillis) * 1_000_000n),
                endTimeUnixNano: String(BigInt(startMillis + 6) * 1_000_000n),
                attributes: [{ key: 'http.route', value: { stringValue: '/tls' } }]
              }
            ]
          }
        ]
      }
    ]
  }
}

function exportOnce(client: TraceServiceClient): Promise<(Error & { code?: number }) | null> {
  return new Promise((resolve) => {
    client.Export(sampleExportRequest(), new Metadata(), (error) => resolve(error))
  })
}

const exportedSpan: RequestSpan = {
  id: 'cccccccccccccccc',
  traceId: 'dddddddddddddddddddddddddddddddd',
  method: 'GET',
  routePattern: '/exported',
  actualPath: '/exported',
  statusCode: 200,
  timing: { start: 1_700_000_000_000, ttfb: null, duration: 3 },
  framework: 'express',
  runtime: 'node'
}

const describeIfOpenssl = opensslAvailable() ? describe : describe.skip

describeIfOpenssl('otlp grpc transport security', () => {
  let authority: PemPair & { keyPath: string; certPath: string }
  let foreignAuthority: PemPair & { keyPath: string; certPath: string }
  let serverPair: PemPair
  let clientPair: PemPair
  let foreignClientPair: PemPair
  let grpcServer: OtlpGrpcServer | undefined
  let ingestedSpans: Array<{ appName: string; spans: RequestSpan[]; childSpans: ChildSpan[] }> = []

  beforeAll(() => {
    workDirectory = mkdtempSync(join(tmpdir(), 'apiscope-otlp-tls-'))
    authority = generateAuthority('otlp-ca')
    foreignAuthority = generateAuthority('foreign-ca')
    serverPair = generateLeaf('otlp-server', authority, 'IP:127.0.0.1,DNS:localhost')
    clientPair = generateLeaf('otlp-client', authority)
    foreignClientPair = generateLeaf('foreign-client', foreignAuthority)
  })

  afterAll(() => {
    rmSync(workDirectory, { recursive: true, force: true })
  })

  afterEach(async () => {
    await grpcServer?.stop()
    grpcServer = undefined
    ingestedSpans = []
    vi.restoreAllMocks()
  })

  async function startReceiver(tls?: { key: string; cert: string; ca?: string; requestCert?: boolean }): Promise<number> {
    grpcServer = createOtlpGrpcServer({
      host: '127.0.0.1',
      port: 0,
      ...(tls === undefined ? {} : { tls }),
      async ingest(appName, spans, childSpans) {
        ingestedSpans.push({ appName, spans, childSpans })
      }
    })
    return grpcServer.start()
  }

  it('serves TLS with the configured key and certificate', async () => {
    const port = await startReceiver({ key: serverPair.key, cert: serverPair.cert })
    const client = traceServiceClient(`localhost:${port}`, credentials.createSsl(Buffer.from(authority.cert)))
    expect(await exportOnce(client)).toBeNull()
    client.close()
    expect(ingestedSpans[0]?.spans[0]?.routePattern).toBe('/tls')
  })

  it('refuses plaintext clients when TLS is configured', async () => {
    const port = await startReceiver({ key: serverPair.key, cert: serverPair.cert })
    const client = traceServiceClient(`127.0.0.1:${port}`, credentials.createInsecure())
    const error = await exportOnce(client)
    client.close()
    expect(error?.code).toBe(status.UNAVAILABLE)
    expect(ingestedSpans).toHaveLength(0)
  })

  it('keeps serving plaintext when no TLS is configured', async () => {
    const port = await startReceiver()
    const client = traceServiceClient(`127.0.0.1:${port}`, credentials.createInsecure())
    expect(await exportOnce(client)).toBeNull()
    client.close()
    expect(ingestedSpans).toHaveLength(1)
  })

  it('requires a client certificate from the configured CA when mutual TLS is configured', async () => {
    const port = await startReceiver({ key: serverPair.key, cert: serverPair.cert, ca: authority.cert, requestCert: true })
    const anonymousClient = traceServiceClient(`localhost:${port}`, credentials.createSsl(Buffer.from(authority.cert)))
    expect((await exportOnce(anonymousClient))?.code).toBe(status.UNAVAILABLE)
    anonymousClient.close()
    const foreignClient = traceServiceClient(
      `localhost:${port}`,
      credentials.createSsl(Buffer.from(authority.cert), Buffer.from(foreignClientPair.key), Buffer.from(foreignClientPair.cert))
    )
    expect((await exportOnce(foreignClient))?.code).toBe(status.UNAVAILABLE)
    foreignClient.close()
    expect(ingestedSpans).toHaveLength(0)
    const trustedClient = traceServiceClient(
      `localhost:${port}`,
      credentials.createSsl(Buffer.from(authority.cert), Buffer.from(clientPair.key), Buffer.from(clientPair.cert))
    )
    expect(await exportOnce(trustedClient)).toBeNull()
    trustedClient.close()
    expect(ingestedSpans).toHaveLength(1)
  })

  it('exports over TLS to an https:// grpc endpoint', async () => {
    const port = await startReceiver({ key: serverPair.key, cert: serverPair.cert })
    const exporter = createOtlpExporter({ endpoint: `https://127.0.0.1:${port}`, protocol: 'grpc', serviceName: 'demo', tls: { ca: authority.cert } })
    await exporter.export([exportedSpan], [])
    await exporter.shutdown()
    expect(ingestedSpans[0]?.spans[0]?.routePattern).toBe('/exported')
  })

  it('exports over TLS to a grpcs:// endpoint', async () => {
    const port = await startReceiver({ key: serverPair.key, cert: serverPair.cert })
    const exporter = createOtlpExporter({ endpoint: `grpcs://127.0.0.1:${port}`, protocol: 'grpc', serviceName: 'demo', tls: { ca: authority.cert } })
    await exporter.export([exportedSpan], [])
    await exporter.shutdown()
    expect(ingestedSpans).toHaveLength(1)
  })

  it('presents the configured client certificate to a mutual TLS grpc endpoint', async () => {
    const port = await startReceiver({ key: serverPair.key, cert: serverPair.cert, ca: authority.cert, requestCert: true })
    const exporter = createOtlpExporter({
      endpoint: `https://127.0.0.1:${port}`,
      protocol: 'grpc',
      serviceName: 'demo',
      tls: { ca: authority.cert, cert: clientPair.cert, key: clientPair.key }
    })
    await exporter.export([exportedSpan], [])
    await exporter.shutdown()
    expect(ingestedSpans).toHaveLength(1)
  })

  it('verifies the server certificate of an https:// grpc endpoint', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = await startReceiver({ key: serverPair.key, cert: serverPair.cert })
    const exporter = createOtlpExporter({ endpoint: `https://127.0.0.1:${port}`, protocol: 'grpc', serviceName: 'demo' })
    await exporter.export([exportedSpan], [])
    await exporter.shutdown()
    expect(ingestedSpans).toHaveLength(0)
    expect(errorLog).toHaveBeenCalledTimes(1)
  })

  it('rejects a grpc endpoint whose certificate does not name its IP address', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    const hostnameOnlyPair = generateLeaf('hostname-only-server', authority, 'DNS:localhost')
    const port = await startReceiver({ key: hostnameOnlyPair.key, cert: hostnameOnlyPair.cert })
    const exporter = createOtlpExporter({ endpoint: `https://127.0.0.1:${port}`, protocol: 'grpc', serviceName: 'demo', tls: { ca: authority.cert } })
    await exporter.export([exportedSpan], [])
    await exporter.shutdown()
    expect(ingestedSpans).toHaveLength(0)
    expect(errorLog).toHaveBeenCalledTimes(1)
  })

  it('does not speak plaintext to an https:// grpc endpoint', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = await startReceiver()
    const exporter = createOtlpExporter({ endpoint: `https://127.0.0.1:${port}`, protocol: 'grpc', serviceName: 'demo', tls: { ca: authority.cert } })
    await exporter.export([exportedSpan], [])
    await exporter.shutdown()
    expect(ingestedSpans).toHaveLength(0)
    expect(errorLog).toHaveBeenCalledTimes(1)
  })

  it('exports in plaintext only to an http:// grpc endpoint', async () => {
    const port = await startReceiver()
    const exporter = createOtlpExporter({ endpoint: `http://127.0.0.1:${port}`, protocol: 'grpc', serviceName: 'demo' })
    await exporter.export([exportedSpan], [])
    await exporter.shutdown()
    expect(ingestedSpans).toHaveLength(1)
  })

  it('refuses TLS material for a plaintext endpoint instead of silently ignoring it', () => {
    expect(() =>
      createOtlpExporter({ endpoint: 'http://127.0.0.1:4317', protocol: 'grpc', serviceName: 'demo', tls: { ca: authority.cert } })
    ).toThrow(/otlp export tls is configured but the endpoint http:\/\/127\.0\.0\.1:4317 is not https/)
    expect(() =>
      createOtlpExporter({ endpoint: 'http://127.0.0.1:4318', protocol: 'http/json', serviceName: 'demo', tls: { ca: authority.cert } })
    ).toThrow(/is not https/)
  })

  it('refuses a client certificate without its key', () => {
    expect(() =>
      createOtlpExporter({ endpoint: 'https://127.0.0.1:4317', protocol: 'grpc', serviceName: 'demo', tls: { cert: clientPair.cert } })
    ).toThrow(/cert and key must be configured together/)
  })

  it('refuses an endpoint scheme it cannot honour', () => {
    expect(() => createOtlpExporter({ endpoint: 'ftp://127.0.0.1:4317', protocol: 'grpc', serviceName: 'demo' })).toThrow(/unsupported otlp export endpoint scheme/)
    expect(() => createOtlpExporter({ endpoint: 'grpcs://127.0.0.1:4318', protocol: 'http/json', serviceName: 'demo' })).toThrow(
      /unsupported otlp export endpoint scheme/
    )
  })

  describe('http exporters over https', () => {
    let httpsServer: HttpsServer | undefined

    afterEach(async () => {
      const server = httpsServer
      httpsServer = undefined
      if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    function startHttpsCapture(options: { requestCert: boolean }): Promise<{ port: number; received: Promise<{ path: string; contentType: string; authorized: boolean }> }> {
      return new Promise((resolveStarted) => {
        let resolveReceived: (value: { path: string; contentType: string; authorized: boolean }) => void = () => {}
        const received = new Promise<{ path: string; contentType: string; authorized: boolean }>((resolve) => {
          resolveReceived = resolve
        })
        const server = createHttpsServer(
          { key: serverPair.key, cert: serverPair.cert, ca: authority.cert, requestCert: options.requestCert, rejectUnauthorized: options.requestCert },
          (request, response) => {
            request.resume()
            request.on('end', () => {
              response.writeHead(200, { 'content-type': 'application/json' })
              response.end('{}')
              const socket = request.socket as unknown as { authorized?: boolean }
              resolveReceived({ path: request.url ?? '', contentType: request.headers['content-type'] ?? '', authorized: socket.authorized === true })
            })
          }
        )
        httpsServer = server
        server.listen(0, '127.0.0.1', () => {
          const address = server.address()
          if (address === null || typeof address === 'string') throw new Error('no address')
          resolveStarted({ port: address.port, received })
        })
      })
    }

    it('exports json over https trusting the configured CA', async () => {
      const capture = await startHttpsCapture({ requestCert: false })
      const exporter = createOtlpExporter({ endpoint: `https://127.0.0.1:${capture.port}`, protocol: 'http/json', serviceName: 'demo', tls: { ca: authority.cert } })
      await exporter.export([exportedSpan], [])
      const received = await capture.received
      expect(received.path).toBe('/v1/traces')
      expect(received.contentType).toContain('application/json')
    })

    it('exports protobuf over https presenting the configured client certificate', async () => {
      const capture = await startHttpsCapture({ requestCert: true })
      const exporter = createOtlpExporter({
        endpoint: `https://127.0.0.1:${capture.port}`,
        protocol: 'http/protobuf',
        serviceName: 'demo',
        tls: { ca: authority.cert, cert: clientPair.cert, key: clientPair.key }
      })
      await exporter.export([exportedSpan], [])
      const received = await capture.received
      expect(received.contentType).toContain('application/x-protobuf')
      expect(received.authorized).toBe(true)
    })

    it('verifies the https server certificate', async () => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
      const capture = await startHttpsCapture({ requestCert: false })
      const exporter = createOtlpExporter({ endpoint: `https://127.0.0.1:${capture.port}`, protocol: 'http/json', serviceName: 'demo' })
      await exporter.export([exportedSpan], [])
      expect(errorLog).toHaveBeenCalledTimes(1)
    })
  })
})
