import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function prepareDataDirectory(dataDirectory: string): void {
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 })
  chmodSync(dataDirectory, 0o700)
  const gitignorePath = join(dataDirectory, '.gitignore')
  if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, '*\n', { mode: 0o600 })
}
