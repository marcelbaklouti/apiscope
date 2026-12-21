import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { boundChildSpan, boundRequestSpan, boundText } from '../src/bounds'
import { buildCapturedUrl } from '../src/capture'
import { PROTOCOL_VERSION, URL_MAX_LENGTH, VALIDATION_ISSUE_LIMIT } from '../src/constants'
import { decodeWireMessage } from '../src/protocol'
import { isSensitiveHeaderName, isSensitiveParameterName, redactHeaders, redactUrlQuery } from '../src/redact'
import { validateRequestSpan } from '../src/validate'
import { validDbChildSpan, validRequestSpan } from './validate.test'

describe('header value redaction', () => {
  it('redacts credentials in the query of url-valued headers', () => {
    const { headers } = redactHeaders({
      referer: 'https://app.example/reset?token=reset-secret&lang=de',
      location: '/callback?code=oauth-code#access_token=fragment-secret',
      link: '<https://a.example/?page=1>; rel="next", <https://a.example/?sig=signed-secret>; rel="last"'
    })
    expect(headers['referer']).toBe('https://app.example/reset?token=[redacted]&lang=de')
    expect(headers['location']).toBe('/callback?code=[redacted]#access_token=[redacted]')
    expect(headers['link']).toBe('<https://a.example/?page=1>; rel="next", <https://a.example/?sig=[redacted]>; rel="last"')
  })

  it('applies additional query parameter names to header values', () => {
    expect(redactHeaders({ referer: '/a?invite=x' }, [], ['invite']).headers['referer']).toBe('/a?invite=[redacted]')
  })

  it('drops http2 pseudo headers', () => {
    expect(redactHeaders({ ':path': '/x?token=secret', accept: '*/*' }).headers).toEqual({ accept: '*/*' })
  })

  it('redacts identity headers injected by proxies', () => {
    for (const name of ['X-Forwarded-Access-Token', 'Cf-Access-Jwt-Assertion', 'X-Goog-Iap-Jwt-Assertion', 'X-Amzn-Oidc-Data', 'X-Vault-Token', 'X-Session-Id']) {
      expect(isSensitiveHeaderName(name)).toBe(true)
    }
    for (const name of ['accept', 'x-ratelimit-remaining-tokens', 'content-type', 'x-request-id']) {
      expect(isSensitiveHeaderName(name)).toBe(false)
    }
  })
})

describe('query parameter redaction', () => {
  it('recognizes common credential parameters by pattern', () => {
    for (const name of ['private_token', 'client_secret', 'clientSecret', 'refresh-token', 'id_token', 'X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token', 'X-Goog-Signature', 'user[password]', 'filter[code]', 'jwt', 'auth']) {
      expect(isSensitiveParameterName(name), name).toBe(true)
    }
    for (const name of ['page', 'sort', 'max_tokens', 'author', 'keyword', 'monkey', 'postcode']) {
      expect(isSensitiveParameterName(name), name).toBe(false)
    }
  })

  it('treats dashes and underscores alike in additional names', () => {
    expect(redactUrlQuery('/x?invite_code_id=1', ['Invite-Code-Id'])).toBe('/x?invite_code_id=[redacted]')
  })

  it('redacts and caps outbound urls and removes user info', () => {
    expect(buildCapturedUrl('https://user:pw@api.example/a?partner=1&sig=x', ['partner'])).toBe('https://api.example/a?partner=[redacted]&sig=[redacted]')
    expect(buildCapturedUrl(`https://api.example/${'a'.repeat(10_000)}`)).toHaveLength(URL_MAX_LENGTH)
  })
})

describe('bounded validation', () => {
  const batch = (spans: unknown[], childSpans: unknown[] = []) =>
    JSON.stringify({ type: 'span-batch', protocolVersion: PROTOCOL_VERSION, spans, childSpans, droppedCount: 0 })

  function issueCount(raw: string): number {
    const decoded = decodeWireMessage(raw)
    if (decoded.ok || decoded.error.kind !== 'invalid-shape') throw new Error('expected an invalid shape')
    return decoded.error.issues.length
  }

  it('stops collecting issues at the limit', () => {
    expect(issueCount(batch(Array.from({ length: 9000 }, () => ({}))))).toBeLessThanOrEqual(VALIDATION_ISSUE_LIMIT)
  })

  it('rejects oversized arrays without validating every entry', () => {
    expect(issueCount(batch(Array.from({ length: 200_000 }, () => 0)))).toBe(1)
  })

  it('stops validating a flamegraph full of broken nodes', () => {
    let flamegraph: unknown = { children: Array.from({ length: 50_000 }, () => ({})) }
    for (let depth = 0; depth < 400; depth += 1) flamegraph = { name: 'a', file: 'a', line: 1, value: 1, children: [flamegraph] }
    const raw = JSON.stringify({ type: 'profile-result', protocolVersion: PROTOCOL_VERSION, requestId: 'r', ok: true, flamegraph })
    expect(issueCount(raw)).toBeLessThanOrEqual(VALIDATION_ISSUE_LIMIT + 5)
  })

  it('rejects oversized identifiers and impossible numbers', () => {
    const paths = (override: object) => validateRequestSpan({ ...validRequestSpan, ...override }).map((issue) => issue.path)
    expect(paths({ id: 'x'.repeat(129) })).toEqual(['id'])
    expect(paths({ statusCode: 1e9 })).toEqual(['statusCode'])
    expect(paths({ timing: { start: 1e300, ttfb: null, duration: 1 } })).toEqual(['timing.start'])
    expect(paths({ timing: { start: 1, ttfb: null, duration: -1 } })).toEqual(['timing.duration'])
    expect(paths({ timing: { start: 1, ttfb: null, duration: Infinity } })).toEqual(['timing.duration'])
  })
})

describe('span bounds', () => {
  it('truncates oversized text and drops unknown properties', () => {
    const bounded = boundRequestSpan({
      ...validRequestSpan,
      actualPath: `/${'a'.repeat(9000)}`,
      loadRunId: 'r'.repeat(9000),
      extra: 'dropped',
      request: { headers: { a: 'b'.repeat(90_000) }, body: 'c'.repeat(900_000), truncated: false, redactedHeaders: [] }
    } as never)
    expect(JSON.stringify(bounded).length).toBeLessThan(100_000)
    expect(bounded.request?.truncated).toBe(true)
    expect(bounded).not.toHaveProperty('extra')
    expect(bounded).not.toHaveProperty('loadRunId')
  })

  it('keeps ordinary spans unchanged', () => {
    expect(boundRequestSpan(validRequestSpan)).toEqual(validRequestSpan)
    expect(boundChildSpan(validDbChildSpan)).toEqual(validDbChildSpan)
  })
})

describe('boundText', () => {
  it('never leaves half of a surrogate pair at the end', () => {
    const bounded = boundText(`${'a'.repeat(9)}\u{20000}tail`, 10)
    expect(bounded).toBe('a'.repeat(9))
    expect(boundText(`${'a'.repeat(8)}\u{20000}tail`, 10)).toBe(`${'a'.repeat(8)}\u{20000}`)
  })

  it('does not keep the oversized original in memory', () => {
    const megabyte = 1024 * 1024
    setFlagsFromString('--expose-gc')
    const collectGarbage = runInNewContext('gc') as () => void
    collectGarbage()
    const before = process.memoryUsage().heapUsed
    const kept = Array.from({ length: 60 }, (unused, index) => boundText(JSON.parse(`"${index}${'M'.repeat(4 * megabyte)}"`) as string, 256))
    expect(kept).toHaveLength(60)
    collectGarbage()
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(20 * megabyte)
  })
})
