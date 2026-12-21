export interface ConcurrencyGate {
  run<Result>(operation: () => Promise<Result>): Promise<Result>
}

export interface ConcurrencyGateOptions {
  maxConcurrent: number
  maxQueued: number
}

export class QueueFullError extends Error {
  override name = 'QueueFullError'
}

export function createConcurrencyGate(options: ConcurrencyGateOptions): ConcurrencyGate {
  const waiting: Array<() => void> = []
  let running = 0

  function leave(): void {
    const next = waiting.shift()
    if (next === undefined) running -= 1
    else next()
  }

  async function enter(): Promise<void> {
    if (running < options.maxConcurrent) {
      running += 1
      return
    }
    if (waiting.length >= options.maxQueued) throw new QueueFullError('too many operations are waiting')
    await new Promise<void>((resolve) => waiting.push(resolve))
  }

  return {
    async run(operation) {
      await enter()
      try {
        return await operation()
      } finally {
        leave()
      }
    }
  }
}
