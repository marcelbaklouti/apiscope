import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { ACTUAL_PATH_MAX_LENGTH, ERROR_STACK_MAX_BYTES } from '../src/constants'
import { buildActualPath, errorForResponse, toSpanError } from '../src/capture'
import { validateRequestSpan } from '../src/validate'
import type { RequestSpan } from '../src/types'

const encoder = new TextEncoder()

const validRequestSpan: RequestSpan = {
  id: 'span-1',
  traceId: 'trace-1',
  method: 'GET',
  routePattern: '/search',
  actualPath: '/search',
  statusCode: 200,
  timing: { start: 1751630000000, ttfb: 1, duration: 2 },
  framework: 'express',
  runtime: 'node'
}

describe('buildActualPath', () => {
  it('keeps the path and query string', () => {
    expect(buildActualPath('/search?q=shoes&page=2')).toBe('/search?q=shoes&page=2')
  })

  it('keeps a plain path untouched', () => {
    expect(buildActualPath('/users/42')).toBe('/users/42')
  })

  it('redacts sensitive query parameter values', () => {
    expect(buildActualPath('/callback?code=abc&state=xyz&token=t1')).toBe(
      '/callback?code=[redacted]&state=xyz&token=[redacted]'
    )
  })

  it('redacts additional parameter names case-insensitively', () => {
    expect(buildActualPath('/a?Session=1&b=2', ['session'])).toBe('/a?Session=[redacted]&b=2')
  })

  it('strips the origin of absolute urls and the fragment', () => {
    expect(buildActualPath('https://example.test:8080/items?id=3#top')).toBe('/items?id=3')
    expect(buildActualPath('http://example.test')).toBe('/')
    expect(buildActualPath('http://example.test?x=1')).toBe('/?x=1')
  })

  it('drops a dangling question mark', () => {
    expect(buildActualPath('/items?')).toBe('/items')
  })

  it('falls back to a slash for empty or non-string input', () => {
    expect(buildActualPath('')).toBe('/')
    expect(buildActualPath(undefined as unknown as string)).toBe('/')
  })

  it('caps long urls at the maximum length', () => {
    const result = buildActualPath(`/search?q=${'a'.repeat(10_000)}`)
    expect(result.length).toBe(ACTUAL_PATH_MAX_LENGTH)
    expect(result.startsWith('/search?q=aaa')).toBe(true)
  })

  it('never splits a surrogate pair or a percent escape when capping', () => {
    const emojiPath = `/${'😀'.repeat(20)}`
    const cappedEmoji = buildActualPath(emojiPath, [], 10)
    expect(cappedEmoji).toBe(`/${'😀'.repeat(4)}`)
    const cappedEscape = buildActualPath('/a%E2%82%AC', [], 6)
    expect(cappedEscape).toBe('/a%E2')
    expect(buildActualPath('/a%E2%82%AC', [], 4)).toBe('/a')
    expect(buildActualPath('/a%E2%82%AC', [], 3)).toBe('/a')
  })

  it('redacts a sensitive value even when the url is far beyond the cap', () => {
    const result = buildActualPath(`/a?token=${'s'.repeat(50_000)}`)
    expect(result).toBe('/a?token=[redacted]')
  })

  it('always yields a validating actualPath within the cap', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 5000 }), (rawUrl) => {
        const actualPath = buildActualPath(rawUrl)
        expect(actualPath.length).toBeLessThanOrEqual(ACTUAL_PATH_MAX_LENGTH)
        expect(actualPath.startsWith('/')).toBe(true)
        const lastCode = actualPath.charCodeAt(actualPath.length - 1)
        expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
        expect(validateRequestSpan({ ...validRequestSpan, actualPath })).toEqual([])
      })
    )
  })
})

describe('toSpanError', () => {
  it('captures message, name and stack of an Error', () => {
    const error = new TypeError('bad input')
    const spanError = toSpanError(error)
    expect(spanError.message).toBe('bad input')
    expect(spanError.name).toBe('TypeError')
    expect(spanError.stack).toContain('TypeError: bad input')
  })

  it('keeps a digest when present', () => {
    expect(toSpanError(Object.assign(new Error('render'), { digest: 'D1' }))).toMatchObject({
      message: 'render',
      digest: 'D1'
    })
  })

  it('caps the stack at the byte limit', () => {
    const error = new Error('deep')
    error.stack = `Error: deep\n${'    at frame (file.ts:1:1)\n'.repeat(5000)}`
    const spanError = toSpanError(error)
    expect(encoder.encode(spanError.stack).byteLength).toBeLessThanOrEqual(ERROR_STACK_MAX_BYTES)
    expect(spanError.stack?.startsWith('Error: deep')).toBe(true)
  })

  it('handles thrown strings, objects and hostile values without throwing', () => {
    expect(toSpanError('plain failure')).toEqual({ message: 'plain failure' })
    expect(toSpanError({ message: 'object failure', name: 'CustomFailure' })).toEqual({
      message: 'object failure',
      name: 'CustomFailure'
    })
    expect(toSpanError(undefined)).toEqual({ message: 'undefined' })
    const hostile = {
      get message(): string {
        throw new Error('getter exploded')
      },
      toString(): string {
        throw new Error('toString exploded')
      }
    }
    expect(toSpanError(hostile).message).toBe('Unknown error')
    expect(toSpanError(Object.create(null) as object).message).toBe('Unknown error')
  })

  it('produces errors that validate inside a request span', () => {
    const error = toSpanError(new RangeError('out of range'))
    expect(validateRequestSpan({ ...validRequestSpan, error })).toEqual([])
  })
})

describe('errorForResponse', () => {
  const error = { message: 'boom' }

  it('keeps the error when the response is a server error', () => {
    expect(errorForResponse(500, error)).toBe(error)
    expect(errorForResponse(503, error)).toBe(error)
  })

  it('drops the error for client errors and successful responses', () => {
    expect(errorForResponse(404, error)).toBeUndefined()
    expect(errorForResponse(422, error)).toBeUndefined()
    expect(errorForResponse(200, error)).toBeUndefined()
  })
})
