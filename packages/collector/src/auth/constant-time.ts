import { createHash, timingSafeEqual } from 'node:crypto'

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

export function constantTimeEqual(expected: string, presented: string): boolean {
  return timingSafeEqual(sha256(expected), sha256(presented))
}
