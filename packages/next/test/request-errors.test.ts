import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SpanError } from '@apiscope/core'
import { RequestErrorCorrelator } from '../src/request-errors'

afterEach(() => {
  vi.useRealTimers()
})

function recorder() {
  const emitted: Array<SpanError | undefined> = []
  return { emitted, emit: (error: SpanError | undefined) => emitted.push(error) }
}

describe('RequestErrorCorrelator', () => {
  it('attaches an error reported for the active span while the request is in flight', () => {
    const correlator = new RequestErrorCorrelator()
    const sink = recorder()
    correlator.begin('span-1', 'GET', '/api/users/7?x=1')
    expect(correlator.reportError(new TypeError('render failed'), { method: 'GET', path: '/other' }, 'span-1')).toBe(true)
    correlator.finish('span-1', 500, sink.emit)
    expect(sink.emitted).toHaveLength(1)
    expect(sink.emitted[0]).toMatchObject({ message: 'render failed', name: 'TypeError' })
  })

  it('falls back to matching method and path when there is no active span', () => {
    const correlator = new RequestErrorCorrelator()
    const first = recorder()
    const second = recorder()
    correlator.begin('span-1', 'GET', '/api/users/1')
    correlator.begin('span-2', 'POST', '/api/users/7?draft=true')
    expect(correlator.reportError(new Error('boom'), { method: 'POST', path: '/api/users/7?draft=true' }, null)).toBe(true)
    correlator.finish('span-1', 200, first.emit)
    correlator.finish('span-2', 500, second.emit)
    expect(first.emitted).toEqual([undefined])
    expect(second.emitted[0]?.message).toBe('boom')
  })

  it('matches on the pathname when the reported query string differs', () => {
    const correlator = new RequestErrorCorrelator()
    const sink = recorder()
    correlator.begin('span-1', 'GET', '/blog?name=foo')
    expect(correlator.reportError(new Error('x'), { method: 'GET', path: '/blog' }, null)).toBe(true)
    correlator.finish('span-1', 500, sink.emit)
    expect(sink.emitted[0]?.message).toBe('x')
  })

  it('holds a finished 5xx span briefly and merges a late error into it', () => {
    vi.useFakeTimers()
    const correlator = new RequestErrorCorrelator({ lateErrorWindowMs: 500 })
    const sink = recorder()
    correlator.begin('span-1', 'GET', '/api/fail')
    correlator.finish('span-1', 500, sink.emit)
    expect(sink.emitted).toEqual([])
    expect(correlator.reportError(new Error('late'), { method: 'GET', path: '/api/fail' }, null)).toBe(true)
    expect(sink.emitted).toHaveLength(1)
    expect(sink.emitted[0]?.message).toBe('late')
    vi.advanceTimersByTime(1000)
    expect(sink.emitted).toHaveLength(1)
  })

  it('emits a held 5xx span without an error once the window passes', () => {
    vi.useFakeTimers()
    const correlator = new RequestErrorCorrelator({ lateErrorWindowMs: 500 })
    const sink = recorder()
    correlator.begin('span-1', 'GET', '/api/unavailable')
    correlator.finish('span-1', 503, sink.emit)
    vi.advanceTimersByTime(499)
    expect(sink.emitted).toEqual([])
    vi.advanceTimersByTime(1)
    expect(sink.emitted).toEqual([undefined])
  })

  it('emits successful spans immediately', () => {
    const correlator = new RequestErrorCorrelator()
    const sink = recorder()
    correlator.begin('span-1', 'GET', '/ok')
    correlator.finish('span-1', 200, sink.emit)
    expect(sink.emitted).toEqual([undefined])
  })

  it('keeps an error from a streamed response even when the status is 200', () => {
    const correlator = new RequestErrorCorrelator()
    const sink = recorder()
    correlator.begin('span-1', 'GET', '/page')
    correlator.reportError(new Error('stream failed'), { method: 'GET', path: '/page' }, 'span-1')
    correlator.finish('span-1', 200, sink.emit)
    expect(sink.emitted[0]?.message).toBe('stream failed')
  })

  it('drops an error that matches no request instead of inventing a span', () => {
    const correlator = new RequestErrorCorrelator()
    expect(correlator.reportError(new Error('orphan'), { method: 'GET', path: '/nowhere' }, 'unknown-span')).toBe(false)
  })

  it('keeps the first error when several are reported for one request', () => {
    const correlator = new RequestErrorCorrelator()
    const sink = recorder()
    correlator.begin('span-1', 'GET', '/x')
    correlator.reportError(new Error('first'), { method: 'GET', path: '/x' }, 'span-1')
    correlator.reportError(new Error('second'), { method: 'GET', path: '/x' }, 'span-1')
    correlator.finish('span-1', 500, sink.emit)
    expect(sink.emitted[0]?.message).toBe('first')
  })

  it('bounds the number of tracked requests when responses never finish', () => {
    const correlator = new RequestErrorCorrelator({ maxTrackedRequests: 3 })
    for (let index = 0; index < 10; index++) correlator.begin(`span-${index}`, 'GET', `/r/${index}`)
    expect(correlator.trackedRequestCount).toBe(3)
    expect(correlator.reportError(new Error('old'), { method: 'GET', path: '/r/0' }, null)).toBe(false)
    expect(correlator.reportError(new Error('new'), { method: 'GET', path: '/r/9' }, null)).toBe(true)
  })

  it('never throws when the emitter throws', () => {
    const correlator = new RequestErrorCorrelator()
    correlator.begin('span-1', 'GET', '/x')
    expect(() =>
      correlator.finish('span-1', 200, () => {
        throw new Error('sink exploded')
      })
    ).not.toThrow()
  })
})
