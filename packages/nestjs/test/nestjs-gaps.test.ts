import 'reflect-metadata'
import { Controller, Get, Module, NotFoundException, Param } from '@nestjs/common'
import { APP_INTERCEPTOR, NestFactory } from '@nestjs/core'
import type { INestApplication, Provider } from '@nestjs/common'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCollector, type Collector } from '@apiscope/collector'
import { AdapterRuntime, CollectorTransport } from '@apiscope/adapter-node'
import type { RequestSpan } from '@apiscope/core'
import { ApiscopeModule } from '../src/index'

@Controller('cats')
class CatsController {
  @Get('boom')
  boom() {
    throw new TypeError('meow overflow')
  }

  @Get('missing')
  missing() {
    throw new NotFoundException('no such cat')
  }

  @Get(':id')
  find(@Param('id') id: string) {
    return { id }
  }
}

let collector: Collector | null = null
let app: INestApplication | null = null
let runtime: AdapterRuntime | null = null

afterEach(async () => {
  vi.unstubAllEnvs()
  const activeApp = app
  const activeRuntime = runtime
  const activeCollector = collector
  app = null
  runtime = null
  collector = null
  await activeApp?.close()
  await activeRuntime?.shutdown()
  await activeCollector?.close()
})

async function waitForAdapterConnection(collectorPort: number, appName: string): Promise<void> {
  await vi.waitFor(
    async () => {
      const apps = (await (await fetch(`http://127.0.0.1:${collectorPort}/api/apps`)).json()) as Array<{ name: string; connected: boolean }>
      expect(apps.some((app) => app.name === appName && app.connected)).toBe(true)
    },
    { timeout: 10000 }
  )
}

async function startStack(): Promise<{ baseUrl: string; store: Collector['store'] }> {
  const created = createCollector({ dbPath: ':memory:', port: 0 })
  collector = created
  const collectorAddress = await created.listen()
  const transport = new CollectorTransport({
    collectorUrl: `ws://127.0.0.1:${collectorAddress.port}`,
    app: { name: 'nest-demo', framework: 'nestjs', runtime: 'node', pid: process.pid }
  })
  const adapterRuntime = new AdapterRuntime({ appName: 'nest-demo', framework: 'nestjs', transport })
  runtime = adapterRuntime

  @Module({
    imports: [ApiscopeModule.forRoot({ appName: 'nest-demo', runtime: adapterRuntime })],
    controllers: [CatsController]
  })
  class AppModule {}

  const instance = await NestFactory.create(AppModule, { logger: false })
  app = instance
  await instance.listen(0)
  await waitForAdapterConnection(collectorAddress.port, 'nest-demo')
  return { baseUrl: await instance.getUrl(), store: created.store }
}

async function onlySpan(store: Collector['store']): Promise<RequestSpan> {
  await vi.waitFor(async () => expect(await store.recentSpans(10)).toHaveLength(1), { timeout: 3000 })
  return (await store.recentSpans(10))[0]!
}

function providesInterceptor(providers: Provider[] | undefined): boolean {
  return (providers ?? []).some(
    (provider) => typeof provider === 'object' && 'provide' in provider && provider.provide === APP_INTERCEPTOR
  )
}

describe('ApiscopeModule query string capture', () => {
  it('records the query string with sensitive values redacted', async () => {
    const { baseUrl, store } = await startStack()
    await fetch(`${baseUrl}/cats/42?lives=9&secret=whiskers`)
    const span = await onlySpan(store)
    expect(span.routePattern).toBe('/cats/:id')
    expect(span.actualPath).toBe('/cats/42?lives=9&secret=[redacted]')
  })
})

describe('ApiscopeModule errors', () => {
  it('records message, name and stack', async () => {
    const { baseUrl, store } = await startStack()
    await fetch(`${baseUrl}/cats/boom`)
    const span = await onlySpan(store)
    expect(span.error).toMatchObject({ message: 'meow overflow', name: 'TypeError' })
    expect(span.error?.stack).toContain('TypeError: meow overflow')
  })

  it('records no error for a NotFoundException, like the other adapters', async () => {
    const { baseUrl, store } = await startStack()
    const response = await fetch(`${baseUrl}/cats/missing`)
    expect(response.status).toBe(404)
    const span = await onlySpan(store)
    expect(span.statusCode).toBe(404)
    expect(span.error).toBeUndefined()
  })
})

describe('ApiscopeModule production gating', () => {
  it('registers no interceptor in production or with enabled false', () => {
    expect(providesInterceptor(ApiscopeModule.forRoot({ appName: 'nest-demo', enabled: false }).providers)).toBe(false)
    vi.stubEnv('NODE_ENV', 'production')
    expect(providesInterceptor(ApiscopeModule.forRoot({ appName: 'nest-demo' }).providers)).toBe(false)
    expect(providesInterceptor(ApiscopeModule.forRoot({ appName: 'nest-demo', enabled: true }).providers)).toBe(true)
  })

  it('keeps the app working and opens no connection in production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const upgradeAttempts: string[] = []
    const probe = createServer()
    probe.on('upgrade', (request, socket) => {
      upgradeAttempts.push(request.url ?? '')
      socket.destroy()
    })
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const probeAddress = probe.address()
    if (probeAddress === null || typeof probeAddress === 'string') throw new Error('no address')

    @Module({
      imports: [ApiscopeModule.forRoot({ appName: 'nest-prod', collectorUrl: `ws://127.0.0.1:${probeAddress.port}` })],
      controllers: [CatsController]
    })
    class ProductionModule {}

    const instance = await NestFactory.create(ProductionModule, { logger: false })
    app = instance
    await instance.listen(0)
    const response = await fetch(`${await instance.getUrl()}/cats/3`)
    expect(await response.json()).toEqual({ id: '3' })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(upgradeAttempts).toEqual([])
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  })
})
