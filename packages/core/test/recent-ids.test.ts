import { describe, expect, it } from 'vitest'
import { RecentIdSet } from '../src/recent-ids'

describe('RecentIdSet', () => {
  it('remembers ids up to its capacity and forgets the oldest first', () => {
    const recent = new RecentIdSet(2)
    recent.add('a')
    recent.add('b')
    expect(recent.has('a')).toBe(true)
    recent.add('c')
    expect(recent.has('a')).toBe(false)
    expect(recent.has('b')).toBe(true)
    expect(recent.has('c')).toBe(true)
  })

  it('does not evict anything when an id is added twice', () => {
    const recent = new RecentIdSet(2)
    recent.add('a')
    recent.add('b')
    recent.add('b')
    expect(recent.has('a')).toBe(true)
    expect(recent.size).toBe(2)
  })
})
