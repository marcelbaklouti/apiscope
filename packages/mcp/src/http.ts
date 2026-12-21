import { createServer, type IncomingMessage } from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CollectorClient } from './client'
import { createMcpServer } from './server'

export interface HttpServerOptions {
  port: number
  host?: string
  token?: string
  allowedHosts?: string[]
}

export interface HttpServerHandle {
  port: number
  close(): Promise<void>
}

const loopbackHostnames = new Set(['127.0.0.1', 'localhost', '[::1]'])
const loopbackBindHostPattern = /^(?:localhost|::1|127(?:\.\d{1,3}){3})$/

interface Rejection {
  statusCode: number
  error: string
}

function singleHeader(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name]
  if (value === undefined) return null
  return Array.isArray(value) ? (value[0] ?? null) : value
}

function hostnameOf(hostHeader: string): string {
  const normalized = hostHeader.trim().toLowerCase()
  if (normalized.startsWith('[')) return normalized.slice(0, normalized.indexOf(']') + 1)
  const portSeparator = normalized.lastIndexOf(':')
  return portSeparator === -1 ? normalized : normalized.slice(0, portSeparator)
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function checkToken(request: IncomingMessage, expectedTokenDigest: Buffer | null): Rejection | null {
  if (expectedTokenDigest === null) return null
  const presented = /^Bearer (.+)$/i.exec(singleHeader(request, 'authorization') ?? '')?.[1]
  if (presented !== undefined && timingSafeEqual(sha256(presented), expectedTokenDigest)) return null
  return { statusCode: 401, error: 'unauthorized' }
}

function checkRequestOrigin(request: IncomingMessage, allowedHostnames: ReadonlySet<string> | null): Rejection | null {
  const hostHeader = singleHeader(request, 'host')
  if (hostHeader === null) return { statusCode: 421, error: 'host-not-allowed' }
  if (allowedHostnames !== null && !allowedHostnames.has(hostnameOf(hostHeader))) {
    return { statusCode: 421, error: 'host-not-allowed' }
  }
  const origin = singleHeader(request, 'origin')
  if (origin === null) return null
  try {
    if (new URL(origin).host.toLowerCase() === hostHeader.trim().toLowerCase()) return null
  } catch {}
  return { statusCode: 403, error: 'origin-not-allowed' }
}

export async function startHttpServer(client: CollectorClient, options: HttpServerOptions): Promise<HttpServerHandle> {
  const bindHost = options.host ?? '127.0.0.1'
  const isLoopbackBind = loopbackBindHostPattern.test(bindHost)
  const token = options.token === undefined || options.token === '' ? null : options.token
  if (!isLoopbackBind && token === null) {
    throw new Error(
      `refusing to serve mcp on "${bindHost}" without authentication: pass a bearer token in the token option of startHttpServer, or bind to 127.0.0.1`
    )
  }
  const expectedTokenDigest = token === null ? null : sha256(token)
  const configuredHostnames = (options.allowedHosts ?? []).map((host) => hostnameOf(host))
  const allowedHostnames =
    isLoopbackBind || configuredHostnames.length > 0
      ? new Set([...(isLoopbackBind ? [...loopbackHostnames, bindHost] : []), ...configuredHostnames])
      : null
  const server = createMcpServer(client)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
  await server.connect(transport as Transport)

  const httpServer = createServer((request, response) => {
    const verdict = checkRequestOrigin(request, allowedHostnames) ?? checkToken(request, expectedTokenDigest)
    if (verdict !== null) {
      response.writeHead(verdict.statusCode, {
        'content-type': 'application/json',
        ...(verdict.statusCode === 401 ? { 'www-authenticate': 'Bearer' } : {})
      })
      response.end(JSON.stringify({ error: verdict.error }))
      return
    }
    void transport.handleRequest(request, response).catch(() => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'internal' }))
    })
  })

  const boundPort = await new Promise<number>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(options.port, bindHost, () => {
      const address = httpServer.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('mcp http server failed to bind'))
        return
      }
      resolve(address.port)
    })
  })

  return {
    port: boundPort,
    async close() {
      await server.close()
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) reject(error)
          else resolve()
        })
      })
    }
  }
}
