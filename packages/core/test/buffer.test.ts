import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SpanBuffer } from '../src/buffer'
import type { ChildSpan, RequestSpan } from '../src/types'
import { validRequestSpan } from './validate.test'

function spanWithId(id: string): RequestSpan {
  return { ...validRequestSpan, id }
}

function childOf(parentSpanId: string, id: string): ChildSpan {
  return {
    kind: 'fetch',
    id,
    parentSpanId,
    traceId: validRequestSpan.traceId,
    url: 'http://payments.local/charge',
    method: 'POST',
    statusCode: 200,
    timing: { start: 1, ttfb: 1, duration: 2 }
  }
}

describe('SpanBuffer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('flushes on the interval', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush })
    buffer.pushSpan(spanWithId('a'))
    expect(onFlush).not.toHaveBeenCalled()
    vi.advanceTimersByTime(250)
    expect(onFlush).toHaveBeenCalledWith({ spans: [spanWithId('a')], childSpans: [], droppedCount: 0 })
    buffer.stop()
  })

  it('flushes immediately at the threshold', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush, flushThreshold: 3 })
    buffer.pushSpan(spanWithId('a'))
    buffer.pushSpan(spanWithId('b'))
    expect(onFlush).not.toHaveBeenCalled()
    buffer.pushSpan(spanWithId('c'))
    expect(onFlush).toHaveBeenCalledTimes(1)
    buffer.stop()
  })

  it('does not emit empty flushes', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush })
    vi.advanceTimersByTime(1000)
    expect(onFlush).not.toHaveBeenCalled()
    buffer.stop()
  })

  it('drops oldest beyond capacity and reports droppedCount once', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush, capacity: 2, flushThreshold: 100 })
    buffer.pushSpan(spanWithId('a'))
    buffer.pushSpan(spanWithId('b'))
    buffer.pushSpan(spanWithId('c'))
    buffer.flush()
    expect(onFlush).toHaveBeenCalledWith({ spans: [spanWithId('b'), spanWithId('c')], childSpans: [], droppedCount: 1 })
    buffer.pushSpan(spanWithId('d'))
    buffer.flush()
    expect(onFlush).toHaveBeenLastCalledWith({ spans: [spanWithId('d')], childSpans: [], droppedCount: 0 })
    buffer.stop()
  })

  it('stop flushes remaining events and cancels the timer', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush })
    buffer.pushSpan(spanWithId('a'))
    buffer.stop()
    expect(onFlush).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect(onFlush).toHaveBeenCalledTimes(1)
  })
  it('holds child spans back until their parent span is pushed, across interval flushes', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush })
    buffer.pushChildSpan(childOf('parent', 'child-1'))
    vi.advanceTimersByTime(250)
    expect(onFlush).not.toHaveBeenCalled()
    buffer.pushChildSpan(childOf('parent', 'child-2'))
    buffer.pushSpan(spanWithId('parent'))
    vi.advanceTimersByTime(250)
    expect(onFlush).toHaveBeenCalledTimes(1)
    expect(onFlush).toHaveBeenCalledWith({
      spans: [spanWithId('parent')],
      childSpans: [childOf('parent', 'child-1'), childOf('parent', 'child-2')],
      droppedCount: 0
    })
    buffer.stop()
  })

  it('never splits a parent from its child spans at the flush threshold', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush, flushThreshold: 3 })
    buffer.pushChildSpan(childOf('parent', 'child-1'))
    buffer.pushChildSpan(childOf('parent', 'child-2'))
    buffer.pushChildSpan(childOf('parent', 'child-3'))
    expect(onFlush).not.toHaveBeenCalled()
    buffer.pushSpan(spanWithId('parent'))
    expect(onFlush).toHaveBeenCalledTimes(1)
    expect(onFlush.mock.calls[0]?.[0].childSpans).toHaveLength(3)
    buffer.stop()
  })

  it('forwards a child span that finishes after its parent was already sent', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush })
    buffer.pushSpan(spanWithId('parent'))
    buffer.flush()
    buffer.pushChildSpan(childOf('parent', 'late-child'))
    buffer.flush()
    expect(onFlush).toHaveBeenLastCalledWith({ spans: [], childSpans: [childOf('parent', 'late-child')], droppedCount: 0 })
    buffer.stop()
  })

  it('drops child spans whose parent never arrives and counts them', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush, pendingChildMaxAgeMs: 1000 })
    buffer.pushChildSpan(childOf('abandoned', 'orphan-1'))
    buffer.pushChildSpan(childOf('abandoned', 'orphan-2'))
    vi.advanceTimersByTime(1250)
    expect(onFlush).toHaveBeenCalledWith({ spans: [], childSpans: [], droppedCount: 2 })
    buffer.stop()
  })

  it('counts pending child spans towards capacity and drops the oldest first', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush, capacity: 2, flushThreshold: 100 })
    buffer.pushChildSpan(childOf('first', 'first-child'))
    buffer.pushChildSpan(childOf('second', 'second-child'))
    buffer.pushChildSpan(childOf('third', 'third-child'))
    buffer.pushSpan(spanWithId('third'))
    buffer.flush()
    expect(onFlush).toHaveBeenCalledWith({ spans: [spanWithId('third')], childSpans: [childOf('third', 'third-child')], droppedCount: 2 })
    buffer.stop()
  })

  it('reports pending child spans as dropped when stopped', () => {
    const onFlush = vi.fn()
    const buffer = new SpanBuffer({ onFlush })
    buffer.pushChildSpan(childOf('in-flight', 'unfinished'))
    buffer.stop()
    expect(onFlush).toHaveBeenCalledWith({ spans: [], childSpans: [], droppedCount: 1 })
  })
})
