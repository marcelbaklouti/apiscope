import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CollectorClient } from '../src/client'
import { startHttpServer, type HttpServerHandle } from '../src/http'
import { createMcpServer } from '../src/server'

let handle: HttpServerHandle | undefined

afterEach(async () => {
  await handle?.close()
  handle = undefined
})

function recordingClient(startedRuns: unknown[]): CollectorClient {
  return {
    listRoutes: async () => [],
    querySpans: async () => [],
    getSpan: async () => null,
    startLoadRun: async (body: unknown) => {
      startedRuns.push(body)
      return { runId: 'run-1' }
    },
    getRun: async () => null,
    generateScenario: async () => ({})
  } as unknown as CollectorClient
}

function postStatus(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }
      },
      (incoming) => {
        incoming.resume()
        incoming.on('end', () => resolve(incoming.statusCode ?? 0))
      }
    )
    outgoing.on('error', reject)
    outgoing.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
      })
    )
  })
}

describe('mcp security', () => {
  it('refuses rebound Host headers and foreign origins on the http transport', async () => {
    handle = await startHttpServer(recordingClient([]), { port: 0 })
    expect(await postStatus(handle.port, { host: `evil.example:${handle.port}` })).toBe(421)
    expect(await postStatus(handle.port, { host: `127.0.0.1:${handle.port}`, origin: 'https://evil.example' })).toBe(403)
    expect(await postStatus(handle.port, { host: `127.0.0.1:${handle.port}` })).toBe(200)
  })

  it('does not accept hooksModule or allowRemoteHosts in run_load_scenario', async () => {
    const startedRuns: unknown[] = []
    const mcpServer = createMcpServer(recordingClient(startedRuns))
    const mcpClient = new Client({ name: 'test-client', version: '0.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)])
    const scenario = {
      name: 'mcp',
      baseUrl: 'http://127.0.0.1:3000',
      targets: [{ method: 'GET', path: '/' }],
      model: { kind: 'open', phases: [{ durationMs: 1000, rps: 5 }] }
    }
    const forbidden = await mcpClient.callTool({ name: 'run_load_scenario', arguments: { scenario: { ...scenario, hooksModule: '/tmp/evil.mjs' } } })
    expect(forbidden.isError).toBe(true)
    const remote = await mcpClient.callTool({ name: 'run_load_scenario', arguments: { scenario: { ...scenario, allowRemoteHosts: ['victim.example'] } } })
    expect(remote.isError).toBe(true)
    const unbounded = await mcpClient.callTool({
      name: 'run_load_scenario',
      arguments: { scenario: { ...scenario, model: { kind: 'open', phases: [{ durationMs: 1000, rps: 10_000_000 }] } } }
    })
    expect(unbounded.isError).toBe(true)
    expect(startedRuns).toHaveLength(0)
    const accepted = await mcpClient.callTool({ name: 'run_load_scenario', arguments: { scenario } })
    expect(accepted.isError).not.toBe(true)
    expect(startedRuns).toHaveLength(1)
    await mcpClient.close()
  })
})
