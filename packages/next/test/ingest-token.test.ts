import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withApiscope } from '../src/index'
import { createServer } from 'node:http'

async function startUpgradeRecorder(): Promise<{ url: string; authorization: Promise<string | undefined>; close(): Promise<void> }> {
  let resolveAuthorization: (value: string | undefined) => void = () => {}
  const authorization = new Promise<string | undefined>((resolve) => {
    resolveAuthorization = resolve
  })
  const server = createServer()
  server.on('upgrade', (request, socket) => {
    resolveAuthorization(request.headers.authorization)
    socket.destroy()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  return {
    url: `ws://127.0.0.1:${address.port}`,
    authorization,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('withApiscope ingest token', () => {
  it('forwards the ingestToken option to the collector connection', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    const recorder = await startUpgradeRecorder()
    const projectDir = mkdtempSync(join(tmpdir(), 'apiscope-next-token-'))
    const adapter = withApiscope({ appName: 'next-demo', projectDir, collectorUrl: recorder.url, ingestToken: 'next-token' })
    await adapter.register()
    expect(await recorder.authorization).toBe('Bearer next-token')
    await recorder.close()
  })
})
