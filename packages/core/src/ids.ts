const sha256RoundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]

const sha256InitialHash = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
]

function rightRotate(value: number, amount: number): number {
  return (value >>> amount) | (value << (32 - amount))
}

function sha256Hex(input: string): string {
  const message = new TextEncoder().encode(input)
  const bitLength = BigInt(message.length) * 8n
  const paddingLength = (message.length % 64 < 56 ? 56 : 120) - (message.length % 64)
  const padded = new Uint8Array(message.length + paddingLength + 8)
  padded.set(message)
  padded[message.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setBigUint64(padded.length - 8, bitLength, false)

  const hash = [...sha256InitialHash]
  const words = new Uint32Array(64)

  for (let chunkStart = 0; chunkStart < padded.length; chunkStart += 64) {
    for (let wordIndex = 0; wordIndex < 16; wordIndex += 1) {
      words[wordIndex] = view.getUint32(chunkStart + wordIndex * 4, false)
    }
    for (let wordIndex = 16; wordIndex < 64; wordIndex += 1) {
      const previous15 = words[wordIndex - 15]!
      const previous2 = words[wordIndex - 2]!
      const sigma0 = rightRotate(previous15, 7) ^ rightRotate(previous15, 18) ^ (previous15 >>> 3)
      const sigma1 = rightRotate(previous2, 17) ^ rightRotate(previous2, 19) ^ (previous2 >>> 10)
      words[wordIndex] = (words[wordIndex - 16]! + sigma0 + words[wordIndex - 7]! + sigma1) >>> 0
    }

    let [a, b, c, d, e, f, g, h] = hash as [number, number, number, number, number, number, number, number]

    for (let round = 0; round < 64; round += 1) {
      const bigSigma1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)
      const choice = (e & f) ^ (~e & g)
      const temp1 = (h + bigSigma1 + choice + sha256RoundConstants[round]! + words[round]!) >>> 0
      const bigSigma0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)
      const majority = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (bigSigma0 + majority) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    hash[0] = (hash[0]! + a) >>> 0
    hash[1] = (hash[1]! + b) >>> 0
    hash[2] = (hash[2]! + c) >>> 0
    hash[3] = (hash[3]! + d) >>> 0
    hash[4] = (hash[4]! + e) >>> 0
    hash[5] = (hash[5]! + f) >>> 0
    hash[6] = (hash[6]! + g) >>> 0
    hash[7] = (hash[7]! + h) >>> 0
  }

  return hash.map((word) => word.toString(16).padStart(8, '0')).join('')
}

const RANDOM_POOL_BYTES = 4096
const hexByByte = Array.from({ length: 256 }, (unused, byte) => byte.toString(16).padStart(2, '0'))
const randomPool = new Uint8Array(RANDOM_POOL_BYTES)
let randomPoolOffset = RANDOM_POOL_BYTES

function randomHex(byteLength: number): string {
  if (randomPoolOffset + byteLength > RANDOM_POOL_BYTES) {
    globalThis.crypto.getRandomValues(randomPool)
    randomPoolOffset = 0
  }
  let hex = ''
  let allZero = true
  for (let index = randomPoolOffset; index < randomPoolOffset + byteLength; index++) {
    const byte = randomPool[index]!
    if (byte !== 0) allZero = false
    hex += hexByByte[byte]
  }
  randomPoolOffset += byteLength
  return allZero ? randomHex(byteLength) : hex
}

export function newTraceId(): string {
  return randomHex(16)
}

export function newSpanId(): string {
  return randomHex(8)
}

export function normalizeTraceId(value: string): string {
  if (/^[0-9a-f]{32}$/.test(value)) return value
  return sha256Hex(value).slice(0, 32)
}

export function normalizeSpanId(value: string): string {
  if (/^[0-9a-f]{16}$/.test(value)) return value
  return sha256Hex(value).slice(0, 16)
}
