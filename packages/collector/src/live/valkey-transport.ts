import { GlideClient, GlideClientConfiguration, type ServerCredentials } from '@valkey/valkey-glide'
import type { LiveEvent } from '../live-events'
import type { LiveTransport } from './live-transport'

export interface ValkeyConnection {
  addresses: Array<{ host: string; port: number }>
  useTLS: boolean
  credentials?: ServerCredentials
  databaseId?: number
}

const defaultValkeyPort = 6379
const tlsProtocols: ReadonlySet<string> = new Set(['valkeys:', 'rediss:'])
const plaintextProtocols: ReadonlySet<string> = new Set(['valkey:', 'redis:'])

function parseUrlWithoutLeakingIt(url: string): URL {
  try {
    return new URL(url)
  } catch {
    throw new Error('invalid valkey url: expected valkey://[user:password@]host[:port][/database]')
  }
}

function decodeUserinfoComponent(component: string, label: string): string {
  try {
    return decodeURIComponent(component)
  } catch {
    throw new Error(`invalid valkey url: the ${label} is not valid percent-encoding`)
  }
}

function credentialsFromUrl(parsed: URL): ServerCredentials | undefined {
  const username = decodeUserinfoComponent(parsed.username, 'username')
  const password = decodeUserinfoComponent(parsed.password, 'password')
  if (password === '') {
    if (username !== '') throw new Error('invalid valkey url: a username needs a password (valkey://user:password@host)')
    return undefined
  }
  return username === '' ? { password } : { username, password }
}

function databaseIdFromUrl(parsed: URL): number | undefined {
  const databasePath = parsed.pathname.replace(/^\//, '')
  if (databasePath === '') return undefined
  if (!/^\d{1,5}$/.test(databasePath)) throw new Error('invalid valkey url: the path must be a numeric database index')
  return Number(databasePath)
}

export function valkeyConnectionFromUrl(url: string): ValkeyConnection {
  const parsed = parseUrlWithoutLeakingIt(url)
  const useTLS = tlsProtocols.has(parsed.protocol)
  if (!useTLS && !plaintextProtocols.has(parsed.protocol)) {
    throw new Error('invalid valkey url: the scheme must be valkey://, valkeys://, redis:// or rediss://')
  }
  const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1')
  if (host === '') throw new Error('invalid valkey url: a host is required')
  const credentials = credentialsFromUrl(parsed)
  const databaseId = databaseIdFromUrl(parsed)
  return {
    addresses: [{ host, port: parsed.port === '' ? defaultValkeyPort : Number(parsed.port) }],
    useTLS,
    ...(credentials === undefined ? {} : { credentials }),
    ...(databaseId === undefined ? {} : { databaseId })
  }
}

export async function createValkeyLiveTransport(options: { url: string; channel?: string }): Promise<LiveTransport> {
  const channel = options.channel ?? 'apiscope:live'
  const connection = valkeyConnectionFromUrl(options.url)
  const listeners = new Set<(event: LiveEvent) => void>()

  const publisher = await GlideClient.createClient({ ...connection })
  const subscriber = await GlideClient.createClient({
    ...connection,
    pubsubSubscriptions: {
      channelsAndPatterns: {
        [GlideClientConfiguration.PubSubChannelModes.Exact]: new Set([channel])
      },
      callback: (message) => {
        const payload = typeof message.message === 'string' ? message.message : message.message.toString()
        try {
          const event = JSON.parse(payload) as LiveEvent
          for (const listener of listeners) listener(event)
        } catch {}
      }
    }
  }).catch((error: unknown) => {
    publisher.close()
    throw error
  })

  return {
    publish(event) {
      void publisher.publish(JSON.stringify(event), channel).catch(() => {})
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async close() {
      listeners.clear()
      subscriber.close()
      publisher.close()
    }
  }
}
