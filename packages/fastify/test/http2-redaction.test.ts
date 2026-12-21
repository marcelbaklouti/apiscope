import { connect } from 'node:http2'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { AdapterRuntime } from '@apiscope/adapter-node'
import type { RequestSpan } from '@apiscope/core'
import { apiscopeFastify } from '../src/index'

it('keeps http2 pseudo headers and their query secrets out of the span', async () => {
  const runtime = new AdapterRuntime({ appName: 'h2', framework: 'fastify' })
  const spans: RequestSpan[] = []
  vi.spyOn(runtime, 'recordSpan').mockImplementation((span) => void spans.push(span))
  const app = Fastify({ http2: true })
  await app.register(apiscopeFastify as never, { appName: 'h2', runtime } as never)
  app.get('/reset', async () => 'ok')
  const address = await app.listen({ port: 0, host: '127.0.0.1' })
  const client = connect(address)
  await new Promise<void>((resolve, reject) => {
    const stream = client.request({ ':path': '/reset?token=reset-secret&invite=x' })
    stream.on('error', reject)
    stream.on('end', resolve)
    stream.resume()
    stream.end()
  })
  await vi.waitFor(() => expect(spans).toHaveLength(1))
  client.close()
  await app.close()
  await runtime.shutdown()
  expect(JSON.stringify(spans)).not.toContain('reset-secret')
  expect(Object.keys(spans[0]?.request?.headers ?? {}).filter((name) => name.startsWith(':'))).toEqual([])
})
