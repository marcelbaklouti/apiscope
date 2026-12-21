import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const cliJs = fileURLToPath(new URL('../dist/cli.js', import.meta.url))

describe('apiscope mcp --http', () => {
  it.skipIf(!existsSync(cliJs))('requires APISCOPE_MCP_TOKEN as bearer token when it is set', { timeout: 20000 }, async () => {
    const child = spawn(process.execPath, [cliJs, 'mcp', '--http'], {
      env: { ...process.env, APISCOPE_MCP_TOKEN: 'mcp-token' },
      stdio: ['ignore', 'pipe', 'inherit']
    })
    try {
      const url = await new Promise<string>((resolve, reject) => {
        child.once('exit', (code) => reject(new Error(`mcp server stopped with ${code}`)))
        child.stdout.on('data', (chunk: Buffer) => {
          const announced = /http:\/\/127\.0\.0\.1:\d+/.exec(chunk.toString('utf8'))
          if (announced !== null) resolve(announced[0])
        })
      })
      const statusWith = async (headers: Record<string, string>) => (await fetch(url, { method: 'POST', headers })).status
      expect(await statusWith({})).toBe(401)
      expect(await statusWith({ authorization: 'Bearer mcp-token' })).not.toBe(401)
    } finally {
      child.kill('SIGKILL')
    }
  })
})
