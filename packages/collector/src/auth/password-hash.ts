import { createHmac, randomBytes } from 'node:crypto'

interface Argon2Hash {
  parameterPrefix: string
  salt: string
  digest: string
}

const argon2HashPattern = /^(\$argon2(?:id|i|d)\$(?:v=\d+\$)?([a-z]+=[A-Za-z0-9+/]+(?:,[a-z]+=[A-Za-z0-9+/]+)*)\$)([A-Za-z0-9+/]{11,})\$([A-Za-z0-9+/]{6,})$/
const defaultParameterPrefix = '$argon2id$v=19$m=65536,t=3,p=4$'
const defaultSaltBytes = 16
const defaultDigestBytes = 32

export class InvalidPasswordHashError extends Error {
  override name = 'InvalidPasswordHashError'
}

function parseArgon2Hash(passwordHash: string): Argon2Hash | null {
  const match = argon2HashPattern.exec(passwordHash)
  if (match === null) return null
  const [, parameterPrefix = '', parameterList = '', salt = '', digest = ''] = match
  const costs = new Map(parameterList.split(',').map((parameter) => parameter.split('=') as [string, string]))
  const hasEveryCost = ['m', 't', 'p'].every((name) => /^[1-9]\d{0,9}$/.test(costs.get(name) ?? ''))
  return hasEveryCost ? { parameterPrefix, salt, digest } : null
}

function randomBase64(byteLength: number): string {
  return randomBytes(byteLength).toString('base64').replace(/=+$/, '')
}

function decodedLength(base64: string): number {
  return Buffer.from(base64, 'base64').length
}

export function assertArgon2Hashes(passwordHashes: readonly string[]): void {
  for (const [index, passwordHash] of passwordHashes.entries()) {
    if (parseArgon2Hash(passwordHash) !== null) continue
    throw new InvalidPasswordHashError(
      `apiscope: production.dashboardAuth.users[${index}].passwordHash is not an argon2 hash; generate one with \`node -e "require('argon2').hash(process.argv[1]).then(console.log)" 'your password'\`, and if it passes through a .env or compose file, make sure its $ characters are not expanded`
    )
  }
}

export function createDecoyHashSelector(passwordHashes: readonly string[], selectionKey: string): (username: string) => string {
  const decoys = passwordHashes.flatMap((passwordHash) => {
    const parsed = parseArgon2Hash(passwordHash)
    if (parsed === null) return []
    return [`${parsed.parameterPrefix}${randomBase64(decodedLength(parsed.salt))}$${randomBase64(decodedLength(parsed.digest))}`]
  })
  if (decoys.length === 0) decoys.push(`${defaultParameterPrefix}${randomBase64(defaultSaltBytes)}$${randomBase64(defaultDigestBytes)}`)
  return (username) => {
    const selector = createHmac('sha256', selectionKey).update(`decoy\n${username}`, 'utf8').digest().readUInt32BE(0)
    return decoys[selector % decoys.length] as string
  }
}
