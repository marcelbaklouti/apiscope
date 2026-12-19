import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { createCollector, type Collector } from '@apiscope/collector'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createCollectorClient } from '../src/client'
import { createMcpServer, mcpServerVersion } from '../src/server'

let collector: Collector | undefined

afterEach(async () => {
  await collector?.close()
  collector = undefined
})

function parseText(result: unknown): unknown {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content
  const first = content[0]
  if (first === undefined || first.text === undefined) throw new Error('expected text content')
  return JSON.parse(first.text)
}

async function connectedClient(port: number): Promise<Client> {
  const mcpServer = createMcpServer(createCollectorClient(`http://127.0.0.1:${port}`))
  const mcpClient = new Client({ name: 'parity-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)])
  return mcpClient
}

describe('mcp parity with the dashboard', () => {
  it('reports the package version', () => {
    const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    expect(mcpServerVersion).toBe(packageJson.version)
  })

  it('exposes insights, route stats, dependencies and filtered span search', async () => {
    const runningCollector = createCollector({ dbPath: ':memory:', port: 0 })
    collector = runningCollector
    const { port } = await runningCollector.listen()
    await runningCollector.store.insertBatch('shop', {
      spans: [
        { id: 'ok', traceId: 't1', method: 'GET', routePattern: '/items', actualPath: '/items', statusCode: 200, timing: { start: 1, ttfb: null, duration: 3 }, framework: 'express', runtime: 'node' },
        { id: 'bad', traceId: 't2', method: 'POST', routePattern: '/orders', actualPath: '/orders', statusCode: 500, timing: { start: 2, ttfb: null, duration: 90 }, framework: 'express', runtime: 'node' }
      ],
      childSpans: []
    })
    const mcpClient = await connectedClient(port)
    const toolNames = (await mcpClient.listTools()).tools.map((tool) => tool.name)
    expect(toolNames).toEqual(expect.arrayContaining(['get_insights', 'get_route_stats', 'get_dependencies', 'search_spans', 'replay_span']))
    const insights = parseText(await mcpClient.callTool({ name: 'get_insights', arguments: {} })) as { findings: unknown[] }
    expect(Array.isArray(insights.findings)).toBe(true)
    const routeStats = parseText(await mcpClient.callTool({ name: 'get_route_stats', arguments: {} })) as Array<{ routePattern: string }>
    expect(routeStats.map((entry) => entry.routePattern)).toEqual(expect.arrayContaining(['/items', '/orders']))
    const dependencies = parseText(await mcpClient.callTool({ name: 'get_dependencies', arguments: {} }))
    expect(dependencies).toBeTypeOf('object')
    const errors = parseText(await mcpClient.callTool({ name: 'search_spans', arguments: { status: '5xx', method: 'POST' } })) as Array<{ id: string }>
    expect(errors.map((span) => span.id)).toEqual(['bad'])
    await mcpClient.close()
  })
})
