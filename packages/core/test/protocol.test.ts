import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { FLAMEGRAPH_MAX_DEPTH, FLAMEGRAPH_MAX_NODES, PROTOCOL_VERSION } from '../src/index'
import { decodeWireMessage, encodeWireMessage } from '../src/protocol'
import type { HandshakeMessage, ProfileRequestMessage, ProfileResultMessage, SpanBatchMessage, WireMessage } from '../src/protocol'
import type { FlameNode, RequestSpan } from '../src/types'
import { validChildSpan, validDbChildSpan, validRequestSpan } from './validate.test'

const flamegraph: FlameNode = {
  name: '(program)',
  file: '',
  line: 0,
  value: 1200,
  children: [{ name: 'busy', file: 'file:///app.js', line: 4, value: 1200, children: [] }]
}

function profileResultWithNestedFlamegraph(depth: number): string {
  const opening = '{"name":"f","file":"","line":0,"value":1,"children":['.repeat(depth)
  const closing = ']}'.repeat(depth)
  return `{"type":"profile-result","protocolVersion":${PROTOCOL_VERSION},"requestId":"deep","ok":true,"flamegraph":${opening}${closing}}`
}

const profileRequest: ProfileRequestMessage = {
  type: 'profile-request',
  protocolVersion: PROTOCOL_VERSION,
  requestId: 'req-1',
  durationMs: 500
}

const profileResult: ProfileResultMessage = {
  type: 'profile-result',
  protocolVersion: PROTOCOL_VERSION,
  requestId: 'req-1',
  ok: true,
  flamegraph,
  pprofBase64: 'AAA='
}

const handshake: HandshakeMessage = {
  type: 'handshake',
  protocolVersion: PROTOCOL_VERSION,
  app: { name: 'demo', framework: 'fastify', runtime: 'node', pid: 123 },
  routes: [{ method: 'GET', pattern: '/health' }]
}

const batch: SpanBatchMessage = {
  type: 'span-batch',
  protocolVersion: PROTOCOL_VERSION,
  spans: [validRequestSpan],
  childSpans: [validChildSpan],
  droppedCount: 0
}

describe('encodeWireMessage and decodeWireMessage', () => {
  it('round-trips every message type', () => {
    const messages: WireMessage[] = [
      handshake,
      batch,
      { type: 'registry-update', protocolVersion: PROTOCOL_VERSION, routes: [{ method: 'POST', pattern: '/users', sourceFile: 'src/users.ts' }] },
      profileRequest,
      profileResult,
      { type: 'profile-result', protocolVersion: PROTOCOL_VERSION, requestId: 'req-2', ok: false, error: 'profiler unavailable' }
    ]
    for (const message of messages) {
      const decoded = decodeWireMessage(encodeWireMessage(message))
      expect(decoded).toEqual({ ok: true, message })
    }
  })

  it('rejects a profile-request missing requestId or durationMs', () => {
    const decoded = decodeWireMessage(
      JSON.stringify({ type: 'profile-request', protocolVersion: PROTOCOL_VERSION, requestId: '', durationMs: -1 })
    )
    expect(decoded).toEqual({
      ok: false,
      error: {
        kind: 'invalid-shape',
        issues: [
          { path: 'requestId', expected: 'non-empty string' },
          { path: 'durationMs', expected: 'positive number' }
        ]
      }
    })
  })

  it('rejects a profile-result with a malformed nested flamegraph', () => {
    const decoded = decodeWireMessage(
      JSON.stringify({
        type: 'profile-result',
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'req-3',
        ok: true,
        flamegraph: { name: '(program)', file: '', line: 0, value: 'not-a-number', children: [] }
      })
    )
    expect(decoded).toEqual({
      ok: false,
      error: { kind: 'invalid-shape', issues: [{ path: 'flamegraph.value', expected: 'number' }] }
    })
  })

  it('accepts a flamegraph at exactly the maximum depth', () => {
    const decoded = decodeWireMessage(profileResultWithNestedFlamegraph(FLAMEGRAPH_MAX_DEPTH))
    expect(decoded.ok).toBe(true)
  })

  it('rejects a flamegraph nested beyond the maximum depth without overflowing the stack', () => {
    const decoded = decodeWireMessage(profileResultWithNestedFlamegraph(20000))
    expect(decoded.ok).toBe(false)
    if (decoded.ok || decoded.error.kind !== 'invalid-shape') throw new Error('expected invalid-shape')
    expect(decoded.error.issues).toHaveLength(1)
    expect(decoded.error.issues[0]?.expected).toBe(`flamegraph depth <= ${FLAMEGRAPH_MAX_DEPTH}`)
    expect(decoded.error.issues[0]?.path.startsWith('flamegraph.children[0]')).toBe(true)
  })

  it('rejects a flamegraph one level deeper than the maximum depth', () => {
    const decoded = decodeWireMessage(profileResultWithNestedFlamegraph(FLAMEGRAPH_MAX_DEPTH + 1))
    expect(decoded.ok).toBe(false)
  })

  it('rejects a flamegraph with more nodes than the maximum node count', () => {
    const leaf = '{"name":"f","file":"","line":0,"value":1,"children":[]}'
    const wideChildren = new Array(FLAMEGRAPH_MAX_NODES).fill(leaf).join(',')
    const raw = `{"type":"profile-result","protocolVersion":${PROTOCOL_VERSION},"requestId":"wide","ok":true,"flamegraph":{"name":"(program)","file":"","line":0,"value":1,"children":[${wideChildren}]}}`
    const decoded = decodeWireMessage(raw)
    expect(decoded).toEqual({
      ok: false,
      error: { kind: 'invalid-shape', issues: [{ path: 'flamegraph', expected: `flamegraph node count <= ${FLAMEGRAPH_MAX_NODES}` }] }
    })
  })

  it('reports nested flamegraph issues with their full path', () => {
    const decoded = decodeWireMessage(
      JSON.stringify({
        type: 'profile-result',
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'req-4',
        ok: true,
        flamegraph: {
          name: '(program)',
          file: '',
          line: 0,
          value: 2,
          children: [
            { name: 'a', file: '', line: 1, value: 1, children: [] },
            { name: 'b', file: 7, line: 2, value: 1, children: [{ name: 'c', file: '', line: 3, value: 1 }] }
          ]
        }
      })
    )
    expect(decoded).toEqual({
      ok: false,
      error: {
        kind: 'invalid-shape',
        issues: [
          { path: 'flamegraph.children[1].file', expected: 'string' },
          { path: 'flamegraph.children[1].children[0].children', expected: 'array' }
        ]
      }
    })
  })

  it('reports a non-object flamegraph child at its path', () => {
    const decoded = decodeWireMessage(
      JSON.stringify({
        type: 'profile-result',
        protocolVersion: PROTOCOL_VERSION,
        requestId: 'req-5',
        ok: true,
        flamegraph: { name: '(program)', file: '', line: 0, value: 1, children: [5] }
      })
    )
    expect(decoded).toEqual({
      ok: false,
      error: { kind: 'invalid-shape', issues: [{ path: 'flamegraph.children[0]', expected: 'object' }] }
    })
  })

  it('round-trips a span batch carrying a db child span', () => {
    const dbBatch: SpanBatchMessage = {
      type: 'span-batch',
      protocolVersion: PROTOCOL_VERSION,
      spans: [validRequestSpan],
      childSpans: [validChildSpan, validDbChildSpan],
      droppedCount: 0
    }
    const decoded = decodeWireMessage(encodeWireMessage(dbBatch))
    expect(decoded).toEqual({ ok: true, message: dbBatch })
  })

  it('rejects invalid json', () => {
    expect(decodeWireMessage('{oops')).toEqual({ ok: false, error: { kind: 'invalid-json' } })
  })

  it('rejects version mismatches with both versions', () => {
    const decoded = decodeWireMessage(JSON.stringify({ ...handshake, protocolVersion: 99 }))
    expect(decoded).toEqual({
      ok: false,
      error: { kind: 'version-mismatch', received: 99, supported: PROTOCOL_VERSION }
    })
  })

  it('rejects unknown message types', () => {
    const decoded = decodeWireMessage(JSON.stringify({ type: 'nope', protocolVersion: PROTOCOL_VERSION }))
    expect(decoded).toEqual({
      ok: false,
      error: {
        kind: 'invalid-shape',
        issues: [{ path: 'type', expected: 'handshake | span-batch | registry-update | profile-request | profile-result' }]
      }
    })
  })

  it('reports span issues with indexed paths', () => {
    const brokenSpan = { ...validRequestSpan, statusCode: 'x' } as unknown as RequestSpan
    const decoded = decodeWireMessage(encodeWireMessage({ ...batch, spans: [brokenSpan] }))
    expect(decoded).toEqual({
      ok: false,
      error: { kind: 'invalid-shape', issues: [{ path: 'spans[0].statusCode', expected: 'number' }] }
    })
  })

  it('round-trips arbitrary span batches', () => {
    const timingArbitrary = fc.record({
      start: fc.integer({ min: 0 }),
      ttfb: fc.option(fc.integer({ min: 0 }), { nil: null }),
      duration: fc.integer({ min: 0 })
    })
    const spanArbitrary = fc.record(
      {
        id: fc.string(),
        traceId: fc.string(),
        parentSpanId: fc.string(),
        loadRunId: fc.string(),
        method: fc.constantFrom('GET', 'POST', 'PUT', 'DELETE', 'QUERY'),
        routePattern: fc.option(fc.string(), { nil: null }),
        actualPath: fc.string(),
        statusCode: fc.integer({ min: 100, max: 599 }),
        timing: timingArbitrary,
        framework: fc.string(),
        runtime: fc.constantFrom('node', 'bun', 'deno', 'edge')
      },
      { requiredKeys: ['id', 'traceId', 'method', 'routePattern', 'actualPath', 'statusCode', 'timing', 'framework', 'runtime'] }
    )
    fc.assert(
      fc.property(fc.array(spanArbitrary, { maxLength: 5 }), fc.nat(), (spans, droppedCount) => {
        const message: SpanBatchMessage = {
          type: 'span-batch',
          protocolVersion: PROTOCOL_VERSION,
          spans: spans as RequestSpan[],
          childSpans: [],
          droppedCount
        }
        const decoded = decodeWireMessage(encodeWireMessage(message))
        expect(decoded).toEqual({ ok: true, message })
      })
    )
  })
})
