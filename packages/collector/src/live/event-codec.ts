import { createHmac, randomBytes } from 'node:crypto'
import { RecentIdSet } from '@apiscope/core'
import { constantTimeEqual } from '../auth/constant-time'
import type { LiveEvent } from '../live-events'
import { parseLiveEvent } from './event-validation'

export interface LiveEventCodec {
  encode(event: LiveEvent): string
  decode(payload: string): LiveEvent | null
}

export interface LiveEventCodecOptions {
  channel: string
  secret?: string
  now?: () => number
}

export const minimumLiveSecretBytes = 32
export const signedEventMaxAgeMs = 60_000
const rememberedNonces = 50_000
const signedPayloadPattern = /^v1\.(\d{1,16})\.([A-Za-z0-9_-]{16})\.([0-9a-f]{64})\./

function parseJsonEvent(json: string): LiveEvent | null {
  try {
    return parseLiveEvent(JSON.parse(json))
  } catch {
    return null
  }
}

export function createLiveEventCodec(options: LiveEventCodecOptions): LiveEventCodec {
  const { channel, secret } = options
  if (secret === undefined) return { encode: (event) => JSON.stringify(event), decode: parseJsonEvent }
  if (Buffer.byteLength(secret, 'utf8') < minimumLiveSecretBytes) {
    throw new Error(
      `apiscope: production.liveTransport.secret must be at least ${minimumLiveSecretBytes} bytes long; generate one with \`openssl rand -hex 32\` and pass the same value to every replica`
    )
  }
  const now = options.now ?? Date.now
  const seenNonces = new RecentIdSet(rememberedNonces)

  function signatureOf(issuedAt: string, nonce: string, json: string): string {
    return createHmac('sha256', secret as string).update(`${channel}\n${issuedAt}\n${nonce}\n${json}`, 'utf8').digest('hex')
  }

  return {
    encode(event) {
      const json = JSON.stringify(event)
      const issuedAt = String(now())
      const nonce = randomBytes(12).toString('base64url')
      return `v1.${issuedAt}.${nonce}.${signatureOf(issuedAt, nonce, json)}.${json}`
    },
    decode(payload) {
      const match = signedPayloadPattern.exec(payload)
      if (match === null) return null
      const [header, issuedAt = '', nonce = '', signature = ''] = match
      const json = payload.slice(header.length)
      if (!constantTimeEqual(signatureOf(issuedAt, nonce, json), signature)) return null
      if (Math.abs(now() - Number(issuedAt)) > signedEventMaxAgeMs || seenNonces.has(nonce)) return null
      seenNonces.add(nonce)
      return parseJsonEvent(json)
    }
  }
}
