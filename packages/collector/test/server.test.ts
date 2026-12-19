import { afterEach, describe, expect, it } from 'vitest'
import { createCollector } from '../src/index'
import type { Collector } from '../src/index'

let collector: Collector

afterEach(async () => {
  await collector.close()
})

describe('createCollector', () => {
  it('serves a health endpoint on an ephemeral port', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const address = await collector.listen()
    expect(address.host).toBe('127.0.0.1')
    const response = await fetch(`http://127.0.0.1:${address.port}/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok' })
  })

  it('refuses a non-loopback bind without ingest auth unless allowInsecure is set', async () => {
    const dashboardAuth = { authenticate: async () => null, routes: new Map(), requiresLoginRedirect: true, mode: 'password' as const }
    expect(() => createCollector({ dbPath: ':memory:', port: 0, host: '0.0.0.0', dashboardAuth })).toThrow(/ingest auth/)
    collector = createCollector({ dbPath: ':memory:', port: 0, host: '0.0.0.0', dashboardAuth, allowInsecure: true })
    await collector.listen()
  })

  it('returns 404 for unknown paths', async () => {
    collector = createCollector({ dbPath: ':memory:', port: 0 })
    const address = await collector.listen()
    const response = await fetch(`http://127.0.0.1:${address.port}/nope`)
    expect(response.status).toBe(404)
  })
})
