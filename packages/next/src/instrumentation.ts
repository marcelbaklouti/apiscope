import { createAdapterRuntime, subscribeUndici, type AdapterOptions, type AdapterRuntime } from '@apiscope/adapter-node'
import { scanNextRoutes } from './scanner'
import { subscribeHttpServer } from './server-spans'
import { RequestErrorCorrelator } from './request-errors'
import { watchRoutes } from './watcher'

export type NextAdapterOptions = AdapterOptions & {
  projectDir?: string
}

export interface NextRequestErrorInfo {
  path: string
  method: string
  headers?: Record<string, string | string[] | undefined>
}

export interface ApiscopeNextInstrumentation {
  register(): Promise<void>
  onRequestError(error: unknown, request: NextRequestErrorInfo, context: unknown): Promise<void>
  shutdown(): Promise<void>
}

function isNodeRuntime(): boolean {
  return process.env.NEXT_RUNTIME === 'nodejs'
}

export function withApiscope(options: NextAdapterOptions): ApiscopeNextInstrumentation {
  const projectDir = options.projectDir ?? process.cwd()
  const errorCorrelator = new RequestErrorCorrelator()
  const cleanups: Array<() => void> = []
  let runtime: AdapterRuntime | null = null
  let registered = false
  let patterns: string[] = []

  const ensureRuntime = (): AdapterRuntime => {
    runtime ??= createAdapterRuntime('next', options)
    return runtime
  }

  const refreshRoutes = () => {
    try {
      const routes = scanNextRoutes(projectDir)
      patterns = routes.map((route) => route.pattern)
      ensureRuntime().setRoutes(routes)
    } catch {}
  }

  return {
    async register(): Promise<void> {
      try {
        if (!isNodeRuntime() || registered) return
        const activeRuntime = ensureRuntime()
        if (!activeRuntime.enabled) return
        registered = true
        activeRuntime.start()
        refreshRoutes()
        cleanups.push(subscribeHttpServer(activeRuntime, () => patterns, errorCorrelator))
        cleanups.push(subscribeUndici(activeRuntime))
        cleanups.push(watchRoutes(projectDir, refreshRoutes))
      } catch {}
    },
    async onRequestError(error: unknown, request: NextRequestErrorInfo, context: unknown): Promise<void> {
      void context
      try {
        if (!registered || runtime === null) return
        errorCorrelator.reportError(error, request, runtime.currentSpan()?.spanId ?? null)
      } catch {}
    },
    async shutdown(): Promise<void> {
      try {
        for (const cleanup of cleanups.splice(0)) cleanup()
        registered = false
        if (options.runtime === undefined && runtime !== null) await runtime.shutdown()
      } catch {}
    }
  }
}
