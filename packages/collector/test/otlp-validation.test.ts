import { describe, expect, it } from 'vitest'
import { exportRequestToSpans, OtlpValidationError, validateOtlpExportRequest } from '../src/otlp/mapping'

const traceId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const spanId = 'aaaaaaaaaaaaaaaa'

function requestWithSpan(span: Record<string, unknown>): unknown {
  return { resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: 'test' }, spans: [span] }] }] }
}

function validSpan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    traceId,
    spanId,
    name: 'GET /x',
    kind: 2,
    startTimeUnixNano: '1700000000000000000',
    endTimeUnixNano: '1700000000005000000',
    attributes: [{ key: 'http.route', value: { stringValue: '/x' } }],
    ...overrides
  }
}

describe('validateOtlpExportRequest', () => {
  it.each([
    ['an empty object', {}],
    ['null', null],
    ['an array', []],
    ['a string', 'resourceSpans'],
    ['a number', 7],
    ['an object resourceSpans', { resourceSpans: {} }],
    ['a string resourceSpans', { resourceSpans: 'nope' }],
    ['a null resourceSpans entry', { resourceSpans: [null] }],
    ['a non-array scopeSpans', { resourceSpans: [{ scopeSpans: {} }] }],
    ['a non-array spans', { resourceSpans: [{ scopeSpans: [{ spans: 3 }] }] }],
    ['a non-array resource attributes', { resourceSpans: [{ resource: { attributes: 'x' } }] }],
    ['a numeric span', requestWithSpan(5 as never)]
  ])('rejects %s', (_label, input) => {
    expect(() => validateOtlpExportRequest(input)).toThrow(OtlpValidationError)
  })

  it.each([
    ['a short trace id', { traceId: 'abc' }],
    ['a non-hex trace id', { traceId: 'zz'.repeat(16) }],
    ['a missing trace id', { traceId: undefined }],
    ['a numeric span id', { spanId: 12 }],
    ['a short span id', { spanId: 'aaaa' }],
    ['a malformed parent span id', { parentSpanId: 'not-hex-at-all!!' }],
    ['a non-numeric start time', { startTimeUnixNano: 'abc' }],
    ['a negative end time', { endTimeUnixNano: '-5' }],
    ['a fractional start time', { startTimeUnixNano: 1.5 }],
    ['an object name', { name: { x: 1 } }],
    ['an out of range kind', { kind: 99 }],
    ['a string kind', { kind: 'SPAN_KIND_SERVER' }],
    ['a non-object status', { status: 'error' }],
    ['a non-integer status code', { status: { code: 'bad' } }],
    ['a non-array attribute list', { attributes: { key: 'x' } }],
    ['an attribute without a key', { attributes: [{ value: { stringValue: 'x' } }] }],
    ['an attribute with a numeric string value', { attributes: [{ key: 'x', value: { stringValue: 5 } }] }],
    ['an attribute with a malformed int value', { attributes: [{ key: 'x', value: { intValue: '12abc' } }] }],
    ['an attribute with a non-object value', { attributes: [{ key: 'x', value: 'plain' }] }]
  ])('rejects a span with %s', (_label, overrides) => {
    expect(() => validateOtlpExportRequest(requestWithSpan(validSpan(overrides)))).toThrow(OtlpValidationError)
  })

  it('names the offending path in the error', () => {
    expect(() => validateOtlpExportRequest(requestWithSpan(validSpan({ traceId: 'abc' })))).toThrow(
      'resourceSpans[0].scopeSpans[0].spans[0].traceId'
    )
  })

  it('accepts a well-formed request and lowercases hex ids', () => {
    const validated = validateOtlpExportRequest(requestWithSpan(validSpan({ traceId: traceId.toUpperCase(), parentSpanId: 'CCCCCCCCCCCCCCCC' })))
    const span = validated.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(span?.traceId).toBe(traceId)
    expect(span?.parentSpanId).toBe('cccccccccccccccc')
  })

  it('accepts byte ids from protobuf decoding', () => {
    const validated = validateOtlpExportRequest(
      requestWithSpan(validSpan({ traceId: Buffer.from(traceId, 'hex'), spanId: Buffer.from(spanId, 'hex'), parentSpanId: Buffer.alloc(0) }))
    )
    const span = validated.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(span?.traceId).toBe(traceId)
    expect(span?.spanId).toBe(spanId)
    expect(span).not.toHaveProperty('parentSpanId')
  })

  it('treats absent or null optional members as their protobuf defaults', () => {
    const validated = validateOtlpExportRequest({
      resourceSpans: [
        { resource: null, scopeSpans: [{ scope: null, spans: [validSpan({ attributes: null, status: null, name: null, kind: null })] }] },
        {},
        { scopeSpans: [{}] }
      ]
    })
    expect(validated.resourceSpans).toHaveLength(3)
    const span = validated.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(span?.attributes).toEqual([])
    expect(span?.name).toBe('')
    expect(span?.kind).toBe(0)
    expect(span).not.toHaveProperty('status')
    expect(validated.resourceSpans[0]?.resource.attributes).toEqual([])
  })

  it('accepts an empty resourceSpans array', () => {
    expect(validateOtlpExportRequest({ resourceSpans: [] })).toEqual({ resourceSpans: [] })
  })

  it('normalizes json numbers for int64 fields and keeps only known value kinds', () => {
    const validated = validateOtlpExportRequest(
      requestWithSpan(
        validSpan({
          startTimeUnixNano: 1_700_000_000,
          attributes: [
            { key: 'http.response.status_code', value: { intValue: 404 } },
            { key: 'ratio', value: { doubleValue: 0.5 } },
            { key: 'flag', value: { boolValue: true } },
            { key: 'list', value: { arrayValue: { values: [] } } },
            { key: 'empty' }
          ]
        })
      )
    )
    const span = validated.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(span?.startTimeUnixNano).toBe('1700000000')
    expect(span?.attributes).toEqual([
      { key: 'http.response.status_code', value: { intValue: '404' } },
      { key: 'ratio', value: { doubleValue: 0.5 } },
      { key: 'flag', value: { boolValue: true } },
      { key: 'list', value: {} },
      { key: 'empty', value: {} }
    ])
  })

  it('produces input that maps without throwing', () => {
    const validated = validateOtlpExportRequest(requestWithSpan(validSpan({ attributes: [{ key: 'apiscope.runtime', value: { stringValue: 'toaster' } }] })))
    const { spans } = exportRequestToSpans(validated)
    expect(spans[0]?.runtime).toBe('node')
    expect(spans[0]?.timing.duration).toBe(5)
  })

  it('never yields a negative duration when the end precedes the start', () => {
    const validated = validateOtlpExportRequest(
      requestWithSpan(validSpan({ startTimeUnixNano: '1700000000005000000', endTimeUnixNano: '1700000000000000000' }))
    )
    expect(exportRequestToSpans(validated).spans[0]?.timing.duration).toBe(0)
  })
})
