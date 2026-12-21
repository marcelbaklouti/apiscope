import { describe, expect, it } from 'vitest'
import type { RequestSpan } from '@apiscope/core'
import { RouteWindows } from '../src/sampling/route-windows'
import { createKeepAllSampler, createTailSampler } from '../src/sampling/sampler'

function span(overrides: Partial<RequestSpan>): RequestSpan {
  return {
    id: crypto.randomUUID(),
    traceId: 't',
    method: 'GET',
    routePattern: '/x',
    actualPath: '/x',
    statusCode: 200,
    timing: { start: 0, ttfb: null, duration: 10 },
    framework: 'express',
    runtime: 'node',
    ...overrides
  }
}

describe('createKeepAllSampler', () => {
  it('keeps everything', () => {
    const sampler = createKeepAllSampler()
    expect(sampler.keep(span({}))).toBe(true)
    expect(sampler.keep(span({ statusCode: 200 }))).toBe(true)
  })
})

describe('createTailSampler', () => {
  it('always keeps errors', () => {
    const sampler = createTailSampler({ baseProbability: 0, random: () => 0.99 })
    expect(sampler.keep(span({ statusCode: 500 }))).toBe(true)
    expect(sampler.keep(span({ error: { message: 'x' } }))).toBe(true)
  })

  it('drops normal traffic at zero base probability once a baseline exists', () => {
    const sampler = createTailSampler({ baseProbability: 0, random: () => 0.99 })
    for (let index = 0; index < 200; index += 1) sampler.keep(span({ timing: { start: 0, ttfb: null, duration: 10 } }))
    expect(sampler.keep(span({ timing: { start: 0, ttfb: null, duration: 10 } }))).toBe(false)
  })

  it('keeps slow outliers even at zero base probability', () => {
    const sampler = createTailSampler({ baseProbability: 0, outlierQuantile: 0.95, random: () => 0.99 })
    for (let index = 0; index < 200; index += 1) sampler.keep(span({ timing: { start: 0, ttfb: null, duration: 10 } }))
    expect(sampler.keep(span({ timing: { start: 0, ttfb: null, duration: 5000 } }))).toBe(true)
  })

  it('applies base probability to remaining traffic', () => {
    const keepSampler = createTailSampler({ baseProbability: 1, random: () => 0.99 })
    expect(keepSampler.keep(span({}))).toBe(true)
    const dropSampler = createTailSampler({ baseProbability: 0.5, random: () => 0.9 })
    for (let index = 0; index < 200; index += 1) dropSampler.keep(span({ timing: { start: 0, ttfb: null, duration: 10 } }))
    expect(dropSampler.keep(span({ timing: { start: 0, ttfb: null, duration: 10 } }))).toBe(false)
  })

  it('judges unmatched paths of one method against a single shared baseline', () => {
    const sampler = createTailSampler({ baseProbability: 0, random: () => 0.99 })
    const unmatched = (index: number, duration: number) =>
      span({ routePattern: null, actualPath: `/x?n=${index}`, timing: { start: 0, ttfb: null, duration } })
    for (let index = 0; index < 200; index += 1) sampler.keep(unmatched(index, 10))
    expect(sampler.keep(unmatched(1000, 5000))).toBe(true)
    expect(sampler.keep(unmatched(1001, 10))).toBe(false)
  })

  it('compares requests without a route pattern with earlier requests to the same path', () => {
    const sampler = createTailSampler({ baseProbability: 0, random: () => 0.99 })
    const unmatched = (actualPath: string, duration: number) => span({ method: 'POST', routePattern: null, actualPath, timing: { start: 0, ttfb: null, duration } })
    for (let index = 0; index < 450; index += 1) sampler.keep(index % 10 === 0 ? unmatched('/report', 3000) : unmatched('/ping', 5))
    expect(sampler.keep(unmatched('/ping', 2500))).toBe(true)
    expect(sampler.keep(unmatched('/never-seen', 60_000))).toBe(true)
  })

  it('keeps the memory of real routes while visitors request many unknown paths', () => {
    const sampler = createTailSampler({ baseProbability: 0, random: () => 0.99 })
    for (let index = 0; index < 100; index += 1) sampler.keep(span({ routePattern: '/pay' }))
    for (let index = 0; index < 5000; index += 1) sampler.keep(span({ routePattern: null, actualPath: `/unknown/${index}` }))
    expect(sampler.keep(span({ routePattern: '/pay', timing: { start: 0, ttfb: null, duration: 5000 } }))).toBe(true)
  })

  it('does not let one app move the outlier threshold of another app', () => {
    const sampler = createTailSampler({ baseProbability: 0, random: () => 0.99 })
    for (let index = 0; index < 200; index += 1) sampler.keep(span({}), 'billing')
    for (let index = 0; index < 1000; index += 1) sampler.keep(span({ timing: { start: 0, ttfb: null, duration: 1e308 } }), 'shop')
    expect(sampler.keep(span({ timing: { start: 0, ttfb: null, duration: 5000 } }), 'billing')).toBe(true)
  })
})

describe('RouteWindows', () => {
  it('bounds the windows of one app without touching other apps', () => {
    const windows = new RouteWindows({ windowSize: 500, maxWindowsPerApp: 50, maxWindows: 1000 })
    const quiet = windows.windowFor('quiet', 'GET /health')
    windows.observe(quiet, 12)
    for (let index = 0; index < 10_000; index += 1) windows.observe(windows.windowFor('busy', `GET /generated/${index}`), 1)
    expect(windows.size).toBe(51)
    expect(windows.windowFor('quiet', 'GET /health').durations).toEqual([12])
  })

  it('bounds the windows of all apps together', () => {
    const windows = new RouteWindows({ windowSize: 500, maxWindowsPerApp: 50, maxWindows: 1000 })
    for (let index = 0; index < 10_000; index += 1) windows.windowFor(`app-${index}`, 'GET /')
    expect(windows.size).toBe(1000)
  })

  it('grows a window only as samples arrive and then reuses the oldest slot', () => {
    const windows = new RouteWindows({ windowSize: 3 })
    const window = windows.windowFor('app', 'GET /')
    expect(window.durations).toHaveLength(0)
    for (const duration of [1, 2, 3, 4]) windows.observe(window, duration)
    expect(window.durations).toEqual([4, 2, 3])
  })
})
