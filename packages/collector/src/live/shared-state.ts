export interface CounterReading {
  count: number
  remainingMs: number
}

export type LockAttempt = { acquired: true } | { acquired: false; holder: string }

export interface SharedState {
  incrementCounter(key: string, ttlMs: number): Promise<CounterReading>
  decrementCounter(key: string, amount: number): Promise<number>
  takeCounter(key: string): Promise<number>
  setMarker(key: string, ttlMs: number): Promise<void>
  hasMarker(key: string): Promise<boolean>
  acquireLock(key: string, owner: string, ttlMs: number): Promise<LockAttempt>
  renewLock(key: string, owner: string, ttlMs: number): Promise<boolean>
  releaseLock(key: string, owner: string): Promise<void>
  close(): Promise<void>
}

export interface InProcessSharedStateOptions {
  now?: () => number
  maxCounters?: number
}

interface ExpiringCounter {
  count: number
  expiresAt: number
}

interface HeldLock {
  owner: string
  expiresAt: number
}

const defaultMaxCounters = 30_000
const markerSweepIntervalMs = 60_000

export function createInProcessSharedState(options: InProcessSharedStateOptions = {}): SharedState {
  const now = options.now ?? Date.now
  const maxCounters = Math.max(1, options.maxCounters ?? defaultMaxCounters)
  const counters = new Map<string, ExpiringCounter>()
  const markerExpiries = new Map<string, number>()
  const locks = new Map<string, HeldLock>()
  let nextMarkerSweepAt = 0

  function liveCounter(key: string): ExpiringCounter | null {
    const counter = counters.get(key)
    if (counter === undefined) return null
    if (counter.expiresAt > now()) return counter
    counters.delete(key)
    return null
  }

  function liveLock(key: string): HeldLock | null {
    const lock = locks.get(key)
    if (lock === undefined) return null
    if (lock.expiresAt > now()) return lock
    locks.delete(key)
    return null
  }

  function makeRoomForCounter(): void {
    while (counters.size >= maxCounters) {
      const oldestKey = counters.keys().next().value
      if (oldestKey === undefined) return
      counters.delete(oldestKey)
    }
  }

  function sweepExpiredMarkers(): void {
    const currentTime = now()
    if (currentTime < nextMarkerSweepAt) return
    nextMarkerSweepAt = currentTime + markerSweepIntervalMs
    for (const [key, expiresAt] of markerExpiries) {
      if (expiresAt <= currentTime) markerExpiries.delete(key)
    }
  }

  return {
    async incrementCounter(key, ttlMs) {
      let counter = liveCounter(key)
      if (counter === null) {
        makeRoomForCounter()
        counter = { count: 0, expiresAt: now() + ttlMs }
        counters.set(key, counter)
      }
      counter.count += 1
      return { count: counter.count, remainingMs: counter.expiresAt - now() }
    },
    async decrementCounter(key, amount) {
      const counter = liveCounter(key)
      if (counter === null) return 0
      const removed = Math.min(counter.count, amount)
      counter.count -= removed
      if (counter.count <= 0) counters.delete(key)
      return removed
    },
    async takeCounter(key) {
      const counter = liveCounter(key)
      counters.delete(key)
      return counter?.count ?? 0
    },
    async setMarker(key, ttlMs) {
      sweepExpiredMarkers()
      markerExpiries.set(key, now() + ttlMs)
    },
    async hasMarker(key) {
      const expiresAt = markerExpiries.get(key)
      return expiresAt !== undefined && expiresAt > now()
    },
    async acquireLock(key, owner, ttlMs) {
      const held = liveLock(key)
      if (held !== null) return { acquired: false, holder: held.owner }
      locks.set(key, { owner, expiresAt: now() + ttlMs })
      return { acquired: true }
    },
    async renewLock(key, owner, ttlMs) {
      const held = liveLock(key)
      if (held === null || held.owner !== owner) return false
      held.expiresAt = now() + ttlMs
      return true
    },
    async releaseLock(key, owner) {
      if (liveLock(key)?.owner === owner) locks.delete(key)
    },
    async close() {
      counters.clear()
      markerExpiries.clear()
      locks.clear()
    }
  }
}

export interface ResilientSharedStateOptions {
  now?: () => number
  retryAfterMs?: number
  warn?: (message: string) => void
}

const defaultRetryAfterMs = 5000

export function createResilientSharedState(
  primary: SharedState,
  fallback: SharedState = createInProcessSharedState(),
  options: ResilientSharedStateOptions = {}
): SharedState {
  const now = options.now ?? Date.now
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const retryAfterMs = options.retryAfterMs ?? defaultRetryAfterMs
  let retryPrimaryAt = 0
  let warned = false

  async function withFallback<Result>(operation: (state: SharedState) => Promise<Result>): Promise<Result> {
    if (now() < retryPrimaryAt) return operation(fallback)
    try {
      return await operation(primary)
    } catch (error) {
      retryPrimaryAt = now() + retryAfterMs
      if (!warned) {
        warned = true
        const reason = error instanceof Error ? error.name : 'unknown error'
        warn(
          `apiscope: the shared Valkey state is unavailable (${reason}); login throttling, session revocation and the load-run lock fall back to this process until it recovers`
        )
      }
      return operation(fallback)
    }
  }

  return {
    incrementCounter: (key, ttlMs) => withFallback((state) => state.incrementCounter(key, ttlMs)),
    decrementCounter: (key, amount) => withFallback((state) => state.decrementCounter(key, amount)),
    takeCounter: (key) => withFallback((state) => state.takeCounter(key)),
    async setMarker(key, ttlMs) {
      await fallback.setMarker(key, ttlMs)
      await withFallback((state) => state.setMarker(key, ttlMs))
    },
    async hasMarker(key) {
      if (await fallback.hasMarker(key)) return true
      return withFallback((state) => state.hasMarker(key))
    },
    acquireLock: (key, owner, ttlMs) => withFallback((state) => state.acquireLock(key, owner, ttlMs)),
    renewLock: (key, owner, ttlMs) => withFallback((state) => state.renewLock(key, owner, ttlMs)),
    async releaseLock(key, owner) {
      await fallback.releaseLock(key, owner)
      await withFallback((state) => state.releaseLock(key, owner))
    },
    async close() {
      await Promise.allSettled([primary.close(), fallback.close()])
    }
  }
}
