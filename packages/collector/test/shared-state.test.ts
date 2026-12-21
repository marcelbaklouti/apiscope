import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ValkeyContainer, type StartedValkeyContainer } from '@testcontainers/valkey'
import { createInProcessSharedState, createResilientSharedState, type SharedState } from '../src/live/shared-state'
import { createValkeySharedState } from '../src/live/valkey-shared-state'

const externalValkeyUrl = process.env.APISCOPE_VALKEY_URL
const skipValkey = externalValkeyUrl === undefined && process.env.APISCOPE_SKIP_CONTAINERS === 'true'

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function describeSharedState(name: string, skip: boolean, createReplicas: () => Promise<[SharedState, SharedState]>): void {
  describe.skipIf(skip)(`shared state conformance: ${name}`, () => {
    let first: SharedState
    let second: SharedState

    beforeAll(async () => {
      ;[first, second] = await createReplicas()
    }, 120_000)

    afterAll(async () => {
      await first.close()
      await second.close()
    })

    it('counts concurrent increments exactly once each', async () => {
      const readings = await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? first : second).incrementCounter('burst', 5000)))
      expect(readings.map((reading) => reading.count).sort((left, right) => left - right)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1))
    })

    it('keeps the expiry of the first increment', async () => {
      await first.incrementCounter('window', 300)
      await wait(150)
      const laterReading = await second.incrementCounter('window', 300)
      expect(laterReading.count).toBe(2)
      expect(laterReading.remainingMs).toBeLessThanOrEqual(200)
      await wait(250)
      expect((await first.incrementCounter('window', 300)).count).toBe(1)
    })

    it('decrements to zero at most and reports what it removed', async () => {
      await first.incrementCounter('down', 5000)
      await first.incrementCounter('down', 5000)
      await first.incrementCounter('down', 5000)
      expect(await second.decrementCounter('down', 1)).toBe(1)
      expect(await second.decrementCounter('down', 5)).toBe(2)
      expect(await second.decrementCounter('down', 1)).toBe(0)
      expect((await first.incrementCounter('down', 5000)).count).toBe(1)
    })

    it('takes a counter away exactly once', async () => {
      await first.incrementCounter('take', 5000)
      await first.incrementCounter('take', 5000)
      expect((await Promise.all([first.takeCounter('take'), second.takeCounter('take')])).sort()).toEqual([0, 2])
    })

    it('remembers markers until they expire', async () => {
      expect(await second.hasMarker('revoked')).toBe(false)
      await first.setMarker('revoked', 200)
      expect(await second.hasMarker('revoked')).toBe(true)
      await wait(260)
      expect(await second.hasMarker('revoked')).toBe(false)
    })

    it('lets one owner hold a lock and names the holder to everyone else', async () => {
      expect(await first.acquireLock('lock', 'run-1', 300)).toEqual({ acquired: true })
      expect(await second.acquireLock('lock', 'run-2', 300)).toEqual({ acquired: false, holder: 'run-1' })
      expect(await second.renewLock('lock', 'run-2', 5000)).toBe(false)
      await second.releaseLock('lock', 'run-2')
      expect(await second.acquireLock('lock', 'run-2', 300)).toEqual({ acquired: false, holder: 'run-1' })
      expect(await first.renewLock('lock', 'run-1', 300)).toBe(true)
      await first.releaseLock('lock', 'run-1')
      expect(await second.acquireLock('lock', 'run-2', 150)).toEqual({ acquired: true })
      await wait(220)
      expect(await first.acquireLock('lock', 'run-3', 300)).toEqual({ acquired: true })
      expect(await second.renewLock('lock', 'run-2', 300)).toBe(false)
    })
  })
}

let container: StartedValkeyContainer | undefined

afterAll(async () => {
  await container?.stop()
})

describeSharedState('in process', false, async () => {
  const state = createInProcessSharedState()
  return [state, state]
})

describeSharedState('valkey', skipValkey, async () => {
  let url = externalValkeyUrl
  if (url === undefined) {
    container = await new ValkeyContainer('valkey/valkey:8').start()
    url = container.getConnectionUrl()
  }
  const channel = `apiscope:shared-state-test:${Date.now()}`
  return [await createValkeySharedState({ url, channel }), await createValkeySharedState({ url, channel })]
})

describe('in-process shared state', () => {
  it('never tracks more counters than configured', async () => {
    const state = createInProcessSharedState({ maxCounters: 50 })
    for (let index = 0; index < 1000; index += 1) await state.incrementCounter(`client-${index}`, 60_000)
    expect(await state.takeCounter('client-0')).toBe(0)
    expect(await state.takeCounter('client-999')).toBe(1)
  })
})

describe('resilient shared state', () => {
  function failingState(): SharedState {
    const fail = vi.fn(async () => {
      throw new Error('connection refused')
    })
    return {
      incrementCounter: fail,
      decrementCounter: fail,
      takeCounter: fail,
      setMarker: fail,
      hasMarker: fail,
      acquireLock: fail,
      renewLock: fail,
      releaseLock: fail,
      close: fail
    }
  }

  it('falls back to this process, keeps limiting and logs once', async () => {
    const warn = vi.fn()
    const state = createResilientSharedState(failingState(), createInProcessSharedState(), { warn, retryAfterMs: 0 })
    expect((await state.incrementCounter('client', 1000)).count).toBe(1)
    expect((await state.incrementCounter('client', 1000)).count).toBe(2)
    await state.setMarker('revoked', 1000)
    expect(await state.hasMarker('revoked')).toBe(true)
    expect(await state.hasMarker('other')).toBe(false)
    expect(await state.acquireLock('lock', 'run-1', 1000)).toEqual({ acquired: true })
    expect(await state.acquireLock('lock', 'run-2', 1000)).toEqual({ acquired: false, holder: 'run-1' })
    expect(warn).toHaveBeenCalledTimes(1)
    await state.close()
  })

  it('returns to the shared state once it recovers', async () => {
    let currentTime = 0
    const primary = createInProcessSharedState()
    const increment = vi.spyOn(primary, 'incrementCounter').mockRejectedValueOnce(new Error('down'))
    const state = createResilientSharedState(primary, createInProcessSharedState(), { warn: () => {}, retryAfterMs: 1000, now: () => currentTime })
    await state.incrementCounter('client', 60_000)
    await state.incrementCounter('client', 60_000)
    expect(increment).toHaveBeenCalledTimes(1)
    currentTime = 1000
    await state.incrementCounter('client', 60_000)
    expect(increment).toHaveBeenCalledTimes(2)
  })

  it('answers when no valkey server is reachable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const state = await createValkeySharedState({ url: 'valkey://user:hunter2-secret@127.0.0.1:1' })
    expect((await state.incrementCounter('client', 1000)).count).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).not.toContain('hunter2-secret')
    warn.mockRestore()
    await state.close()
  }, 20_000)
})
