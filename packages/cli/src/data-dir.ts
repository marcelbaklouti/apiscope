import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ignoreEverything = '*\n'
const runDatabasePattern = /^ci-\d+-[\da-f-]{36}\.db(-wal|-shm)?$/
const abandonedAfterMs = 24 * 60 * 60 * 1000

export function prepareDataDirectory(dataDirectory: string): void {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 })
  chmodSync(dataDirectory, 0o700)
  const gitignorePath = join(dataDirectory, '.gitignore')
  const isGenerated = !existsSync(gitignorePath) || readFileSync(gitignorePath, 'utf8') === ignoreEverything
  if (isGenerated) writeFileSync(gitignorePath, `${ignoreEverything}!baseline.json\n`, { mode: 0o600 })
}

export function removeAbandonedRunDatabases(dataDirectory: string, now = Date.now()): void {
  for (const name of readdirSync(dataDirectory)) {
    if (!runDatabasePattern.test(name)) continue
    const path = join(dataDirectory, name)
    try {
      if (now - statSync(path).mtimeMs > abandonedAfterMs) rmSync(path, { force: true })
    } catch {}
  }
}
