import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ValkeyContainer, type StartedValkeyContainer } from '@testcontainers/valkey'
import { createValkeyLiveTransport, valkeyConnectionFromUrl } from '../src/live/valkey-transport'
import type { LiveTransport } from '../src/live/live-transport'

describe('valkey connection url', () => {
  it('connects without credentials or tls for a bare valkey url', () => {
    expect(valkeyConnectionFromUrl('valkey://cache.internal:6380')).toEqual({ addresses: [{ host: 'cache.internal', port: 6380 }], useTLS: false })
  })

  it('defaults the port to 6379', () => {
    expect(valkeyConnectionFromUrl('redis://cache.internal').addresses).toEqual([{ host: 'cache.internal', port: 6379 }])
  })

  it('enables tls for valkeys and rediss urls', () => {
    expect(valkeyConnectionFromUrl('valkeys://cache.internal:6380').useTLS).toBe(true)
    expect(valkeyConnectionFromUrl('rediss://cache.internal').useTLS).toBe(true)
  })

  it('passes percent-decoded userinfo as credentials', () => {
    expect(valkeyConnectionFromUrl('valkeys://apiscope%40prod:p%40ss%3Aw%2Frd@cache.internal:6380').credentials).toEqual({
      username: 'apiscope@prod',
      password: 'p@ss:w/rd'
    })
  })

  it('passes a password-only userinfo without a username', () => {
    expect(valkeyConnectionFromUrl('valkey://:s3cret@cache.internal').credentials).toEqual({ password: 's3cret' })
  })

  it('selects the database from the url path', () => {
    expect(valkeyConnectionFromUrl('valkey://cache.internal/3').databaseId).toBe(3)
    expect(valkeyConnectionFromUrl('valkey://cache.internal/')).not.toHaveProperty('databaseId')
  })

  it('strips the brackets from ipv6 hosts', () => {
    expect(valkeyConnectionFromUrl('valkey://[::1]:6390').addresses).toEqual([{ host: '::1', port: 6390 }])
  })

  it.each([
    ['an unsupported scheme', 'http://cache.internal:6379'],
    ['a username without a password', 'valkey://apiscope@cache.internal'],
    ['a non-numeric database', 'valkey://cache.internal/primary'],
    ['a missing host', 'valkey://:6379']
  ])('refuses %s', (_label, url) => {
    expect(() => valkeyConnectionFromUrl(url)).toThrow(/valkey url/)
  })

  it('never echoes credentials when the url is malformed or refused', () => {
    const secretUrls = ['valkey://user:hunter2-secret@', 'valkey://user:hunter2-secret@cache.internal/x', 'ftp://user:hunter2-secret@cache.internal', 'valkey://user:hunter2-secret@cache internal']
    for (const url of secretUrls) {
      let thrown: unknown
      try {
        valkeyConnectionFromUrl(url)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      const error = thrown as Error & Record<string, unknown>
      expect(`${error.message} ${error.stack ?? ''} ${JSON.stringify({ ...error })}`).not.toContain('hunter2-secret')
      expect(error.cause).toBeUndefined()
    }
  })
})

describe.skipIf(process.env.APISCOPE_SKIP_CONTAINERS === 'true')('valkey live transport', () => {
  let container: StartedValkeyContainer
  let url = ''

  beforeAll(async () => {
    container = await new ValkeyContainer('valkey/valkey:8').start()
    url = container.getConnectionUrl()
  }, 120000)

  afterAll(async () => {
    await container.stop()
  })

  it('delivers events published on one instance to subscribers on another', async () => {
    const publisher: LiveTransport = await createValkeyLiveTransport({ url, channel: 'apiscope:test' })
    const subscriber: LiveTransport = await createValkeyLiveTransport({ url, channel: 'apiscope:test' })
    const received: unknown[] = []
    subscriber.subscribe((event) => received.push(event))
    await new Promise((resolve) => setTimeout(resolve, 200))
    publisher.publish({ type: 'dropped', appName: 'web', droppedCount: 3 })
    await vi.waitFor(() => expect(received).toContainEqual({ type: 'dropped', appName: 'web', droppedCount: 3 }), { timeout: 5000 })
    await publisher.close()
    await subscriber.close()
  }, 30000)
})

describe.skipIf(process.env.APISCOPE_SKIP_CONTAINERS === 'true')('valkey live transport with credentials', () => {
  let container: StartedValkeyContainer
  let host = ''
  let port = 0

  beforeAll(async () => {
    container = await new ValkeyContainer('valkey/valkey:8').withPassword('p@ss:w/rd').start()
    host = container.getHost()
    port = container.getPort()
  }, 120000)

  afterAll(async () => {
    await container.stop()
  })

  it('authenticates with the password from the url userinfo', async () => {
    const url = `valkey://:${encodeURIComponent('p@ss:w/rd')}@${host}:${port}`
    const publisher = await createValkeyLiveTransport({ url, channel: 'apiscope:auth' })
    const subscriber = await createValkeyLiveTransport({ url, channel: 'apiscope:auth' })
    const received: unknown[] = []
    subscriber.subscribe((event) => received.push(event))
    await new Promise((resolve) => setTimeout(resolve, 200))
    publisher.publish({ type: 'dropped', appName: 'secured', droppedCount: 1 })
    await vi.waitFor(() => expect(received).toContainEqual({ type: 'dropped', appName: 'secured', droppedCount: 1 }), { timeout: 5000 })
    await publisher.close()
    await subscriber.close()
  }, 30000)

  it('authenticates with an explicit default username', async () => {
    const url = `valkey://default:${encodeURIComponent('p@ss:w/rd')}@${host}:${port}`
    const transport = await createValkeyLiveTransport({ url, channel: 'apiscope:auth' })
    await transport.close()
  }, 30000)

  it('fails to connect without the password', async () => {
    await expect(createValkeyLiveTransport({ url: `valkey://${host}:${port}`, channel: 'apiscope:auth' })).rejects.toThrow()
  }, 30000)
})
