import { GlideClient, Script } from '@valkey/valkey-glide'
import { createResilientSharedState, type SharedState } from './shared-state'
import { defaultValkeyChannel, valkeyConnectionFromUrl } from './valkey-transport'

const incrementSource = `
local count = redis.call('INCR', KEYS[1])
local remaining = redis.call('PTTL', KEYS[1])
if remaining < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  remaining = tonumber(ARGV[1])
end
return {count, remaining}
`

const decrementSource = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local removed = math.min(count, tonumber(ARGV[1]))
if removed <= 0 then return 0 end
if removed >= count then redis.call('DEL', KEYS[1]) else redis.call('DECRBY', KEYS[1], removed) end
return removed
`

const takeSource = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
redis.call('DEL', KEYS[1])
return count
`

const setMarkerSource = `
redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
return 1
`

const acquireLockSource = `
if redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return '' end
return redis.call('GET', KEYS[1])
`

const renewLockSource = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`

const releaseLockSource = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
`

function wholeMilliseconds(durationMs: number): string {
  return String(Math.max(1, Math.ceil(durationMs)))
}

function expectNumber(value: unknown): number {
  const parsed = Number(value)
  if (value === null || !Number.isFinite(parsed)) throw new Error('unexpected reply from valkey')
  return parsed
}

export interface ValkeySharedStateOptions {
  url: string
  channel?: string
}

async function connectValkeySharedState(options: ValkeySharedStateOptions): Promise<SharedState> {
  const keyPrefix = `${options.channel ?? defaultValkeyChannel}:state:`
  const client = await GlideClient.createClient({ ...valkeyConnectionFromUrl(options.url), lazyConnect: true })
  const scripts = {
    increment: new Script(incrementSource),
    decrement: new Script(decrementSource),
    take: new Script(takeSource),
    setMarker: new Script(setMarkerSource),
    acquireLock: new Script(acquireLockSource),
    renewLock: new Script(renewLockSource),
    releaseLock: new Script(releaseLockSource)
  }

  function run(script: Script, key: string, args: string[] = []): Promise<unknown> {
    return client.invokeScript(script, { keys: [`${keyPrefix}${key}`], args })
  }

  return {
    async incrementCounter(key, ttlMs) {
      const reply = await run(scripts.increment, key, [wholeMilliseconds(ttlMs)])
      if (!Array.isArray(reply)) throw new Error('unexpected reply from valkey')
      return { count: expectNumber(reply[0]), remainingMs: expectNumber(reply[1]) }
    },
    async decrementCounter(key, amount) {
      return expectNumber(await run(scripts.decrement, key, [String(amount)]))
    },
    async takeCounter(key) {
      return expectNumber(await run(scripts.take, key))
    },
    async setMarker(key, ttlMs) {
      await run(scripts.setMarker, key, [wholeMilliseconds(ttlMs)])
    },
    async hasMarker(key) {
      return (await client.exists([`${keyPrefix}${key}`])) > 0
    },
    async acquireLock(key, owner, ttlMs) {
      const holder = String((await run(scripts.acquireLock, key, [owner, wholeMilliseconds(ttlMs)])) ?? '')
      return holder === '' ? { acquired: true } : { acquired: false, holder }
    },
    async renewLock(key, owner, ttlMs) {
      return expectNumber(await run(scripts.renewLock, key, [owner, wholeMilliseconds(ttlMs)])) === 1
    },
    async releaseLock(key, owner) {
      await run(scripts.releaseLock, key, [owner])
    },
    async close() {
      client.close()
      for (const script of Object.values(scripts)) script.release()
    }
  }
}

export async function createValkeySharedState(options: ValkeySharedStateOptions): Promise<SharedState> {
  return createResilientSharedState(await connectValkeySharedState(options))
}
