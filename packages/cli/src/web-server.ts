import { spawn, type ChildProcess } from 'node:child_process'
import type { CiWebServerConfig } from './config'

export interface StartedWebServer {
  stop(): Promise<void>
  exited(): boolean
  exitDescription(): string | null
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      return
    }
    process.kill(-child.pid, signal)
  } catch {}
}

export function startWebServer(
  config: CiWebServerConfig,
  cwd: string,
  extraEnv: Record<string, string>,
  log: (line: string) => void
): StartedWebServer {
  const child = spawn(config.command, {
    cwd,
    shell: true,
    detached: process.platform !== 'win32',
    env: { ...process.env, ...extraEnv, ...(config.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let exitDescription: string | null = null
  const forward = (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (line.length > 0) log(`[webServer] ${line}`)
    }
  }
  child.stdout?.on('data', forward)
  child.stderr?.on('data', forward)
  const exitPromise = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      exitDescription = signal === null ? `exit code ${code ?? 'unknown'}` : `signal ${signal}`
      resolve()
    })
    child.once('error', (error) => {
      exitDescription = error.message
      resolve()
    })
  })
  return {
    exited: () => exitDescription !== null,
    exitDescription: () => exitDescription,
    async stop() {
      if (exitDescription !== null) return
      killProcessTree(child, 'SIGTERM')
      const forcedKill = setTimeout(() => killProcessTree(child, 'SIGKILL'), 5000)
      await exitPromise
      clearTimeout(forcedKill)
    }
  }
}
