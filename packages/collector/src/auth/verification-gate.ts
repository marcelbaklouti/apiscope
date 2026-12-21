export interface VerificationGate {
  run<Result>(verification: () => Promise<Result>): Promise<Result>
}

export interface VerificationGateOptions {
  maxConcurrent: number
  maxQueued: number
}

export class VerificationQueueFullError extends Error {
  override name = 'VerificationQueueFullError'
}

export function createVerificationGate(options: VerificationGateOptions): VerificationGate {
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
    if (waiting.length >= options.maxQueued) throw new VerificationQueueFullError('too many password verifications are waiting')
    await new Promise<void>((resolve) => waiting.push(resolve))
  }

  return {
    async run(verification) {
      await enter()
      try {
        return await verification()
      } finally {
        leave()
      }
    }
  }
}
