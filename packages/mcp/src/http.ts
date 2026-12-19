import { createServer, type IncomingMessage } from 'node:http'
import { randomUUID } from 'node:crypto'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CollectorClient } from './client'
import { createMcpServer } from './server'

export interface HttpServerOptions {
  port: number
  host?: string
}

export interface HttpServerHandle {
  port: number
  close(): Promise<void>
}

const loopbackHostnames = new Set(['127.0.0.1', 'localhost', '[::1]'])
const loopbackBindHosts = new Set(['127.0.0.1', 'localhost', '::1'])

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

function checkRequestOrigin(request: IncomingMessage, enforceLoopbackHost: boolean): { statusCode: number; error: string } | null {
  const hostHeader = singleHeader(request, 'host')
  if (hostHeader === null) return { statusCode: 421, error: 'host-not-allowed' }
  if (enforceLoopbackHost && !loopbackHostnames.has(hostnameOf(hostHeader))) {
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
  const server = createMcpServer(client)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
  await server.connect(transport as Transport)

  const bindHost = options.host ?? '127.0.0.1'
  const enforceLoopbackHost = loopbackBindHosts.has(bindHost)
  const httpServer = createServer((request, response) => {
    const verdict = checkRequestOrigin(request, enforceLoopbackHost)
    if (verdict !== null) {
      response.writeHead(verdict.statusCode, { 'content-type': 'application/json' })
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
