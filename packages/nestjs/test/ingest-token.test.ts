import 'reflect-metadata'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { describe, expect, it } from 'vitest'
import { ApiscopeModule } from '../src/index'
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

describe('ApiscopeModule ingest token', () => {
  it('forwards the ingestToken option to the collector connection', async () => {
    const recorder = await startUpgradeRecorder()
    @Module({ imports: [ApiscopeModule.forRoot({ appName: 'nest-demo', collectorUrl: recorder.url, ingestToken: 'nest-token' })] })
    class TokenAppModule {}
    const app = await NestFactory.create(TokenAppModule, { logger: false })
    await app.init()
    expect(await recorder.authorization).toBe('Bearer nest-token')
    await app.close()
    await recorder.close()
  })
})
