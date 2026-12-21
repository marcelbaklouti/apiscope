import { describe, expect, it } from 'vitest'
import { BODY_CAPTURE_LIMIT_BYTES } from '../src/constants'
import { DEFAULT_REDACTED_HEADERS, DEFAULT_REDACTED_QUERY_PARAMS } from '../src/constants'
import { buildCapturedPayload, capBody, redactHeaders, redactTextWithUrls, redactUrlQuery, REDACTED_VALUE } from '../src/redact'
import { toSpanError } from '../src/capture'
import * as fc from 'fast-check'

describe('redactHeaders', () => {
  it('redacts default headers case-insensitively and reports them', () => {
    const result = redactHeaders({ Authorization: 'Bearer token', Accept: 'application/json', 'Set-Cookie': 'a=1' })
    expect(result.headers).toEqual({ Authorization: '[redacted]', Accept: 'application/json', 'Set-Cookie': '[redacted]' })
    expect(result.redactedHeaders.sort()).toEqual(['authorization', 'set-cookie'])
  })

  it('honors additional redaction entries', () => {
    const result = redactHeaders({ 'x-api-key': 'secret' }, ['X-Api-Key'])
    expect(result.headers).toEqual({ 'x-api-key': '[redacted]' })
    expect(result.redactedHeaders).toEqual(['x-api-key'])
  })
})

describe('capBody', () => {
  it('keeps bodies at the byte limit untouched', () => {
    const body = 'a'.repeat(BODY_CAPTURE_LIMIT_BYTES)
    expect(capBody(body)).toEqual({ body, truncated: false })
  })

  it('truncates on byte length, not character length', () => {
    const multibyte = 'ü'.repeat(BODY_CAPTURE_LIMIT_BYTES)
    const result = capBody(multibyte)
    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.body, 'utf8')).toBeLessThanOrEqual(BODY_CAPTURE_LIMIT_BYTES)
    expect(result.body).not.toContain('�')
  })

  it('supports custom limits', () => {
    expect(capBody('abcdef', 3)).toEqual({ body: 'abc', truncated: true })
  })
})

describe('buildCapturedPayload', () => {
  it('combines redaction and capping', () => {
    const payload = buildCapturedPayload({ Cookie: 'session=1' }, 'abcdef', { limitBytes: 4 })
    expect(payload).toEqual({
      headers: { Cookie: '[redacted]' },
      body: 'abcd',
      truncated: true,
      redactedHeaders: ['cookie']
    })
  })

  it('omits body when undefined', () => {
    const payload = buildCapturedPayload({}, undefined)
    expect(payload).toEqual({ headers: {}, truncated: false, redactedHeaders: [] })
  })
})

describe('default header redaction coverage', () => {
  const credentialHeaders = [
    'proxy-authorization',
    'x-api-key',
    'api-key',
    'x-auth-token',
    'x-access-token',
    'x-csrf-token',
    'x-xsrf-token',
    'x-amz-security-token',
    'x-goog-api-key'
  ]

  it('lists every credential-bearing header by default', () => {
    for (const name of credentialHeaders) expect(DEFAULT_REDACTED_HEADERS).toContain(name)
  })

  it('redacts credential-bearing headers without additional configuration', () => {
    const headers = Object.fromEntries(credentialHeaders.map((name) => [name.toUpperCase(), 'secret-value']))
    const result = redactHeaders({ ...headers, accept: 'text/plain' })
    for (const name of credentialHeaders) expect(result.headers[name.toUpperCase()]).toBe(REDACTED_VALUE)
    expect(result.headers['accept']).toBe('text/plain')
    expect(result.redactedHeaders.sort()).toEqual([...credentialHeaders].sort())
  })
})

describe('redactUrlQuery', () => {
  it('redacts sensitive query values in an absolute url and keeps keys and order', () => {
    expect(redactUrlQuery('https://api.example.com/v1/items?page=2&token=abc123&sort=asc&api_key=k')).toBe(
      'https://api.example.com/v1/items?page=2&token=[redacted]&sort=asc&api_key=[redacted]'
    )
  })

  it('redacts every default sensitive parameter case-insensitively', () => {
    const names = ['token', 'access_token', 'api_key', 'apikey', 'key', 'secret', 'password', 'signature', 'sig', 'code']
    for (const name of names) expect(DEFAULT_REDACTED_QUERY_PARAMS).toContain(name)
    const query = names.map((name, index) => `${name.toUpperCase()}=value${index}`).join('&')
    const expected = names.map((name) => `${name.toUpperCase()}=${REDACTED_VALUE}`).join('&')
    expect(redactUrlQuery(`/path?${query}`)).toBe(`/path?${expected}`)
  })

  it('works on a path with a query string and leaves non-sensitive values intact', () => {
    expect(redactUrlQuery('/search?q=hello+world&password=hunter2')).toBe('/search?q=hello+world&password=[redacted]')
  })

  it('matches percent-encoded parameter names', () => {
    expect(redactUrlQuery('/x?%74oken=abc&next=%2Fhome')).toBe('/x?%74oken=[redacted]&next=%2Fhome')
  })

  it('redacts repeated parameters and keeps empty and value-less parameters', () => {
    expect(redactUrlQuery('/x?key=a&key=b&flag&secret=&other=1')).toBe('/x?key=[redacted]&key=[redacted]&flag&secret=[redacted]&other=1')
  })

  it('redacts sensitive parameters carried in the fragment', () => {
    expect(redactUrlQuery('https://app.example.com/cb?state=s#access_token=abc&expires_in=3600')).toBe(
      'https://app.example.com/cb?state=s#access_token=[redacted]&expires_in=3600'
    )
  })

  it('returns urls without sensitive parameters unchanged', () => {
    expect(redactUrlQuery('https://example.com/a/b')).toBe('https://example.com/a/b')
    expect(redactUrlQuery('/a?page=1#top')).toBe('/a?page=1#top')
    expect(redactUrlQuery('')).toBe('')
  })

  it('honors additional parameter names', () => {
    expect(redactUrlQuery('/x?session_id=1&page=2', ['Session_ID'])).toBe('/x?session_id=[redacted]&page=2')
  })

  it('never throws on malformed input', () => {
    expect(redactUrlQuery('http://[zz/?token=%E0%A4%A&x=%')).toBe('http://[zz/?token=[redacted]&x=%')
    expect(redactUrlQuery('%%%?%zz=1&token=%')).toBe('%%%?%zz=1&token=[redacted]')
    expect(redactUrlQuery(undefined as unknown as string)).toBe('')
    fc.assert(
      fc.property(fc.string(), (candidate) => {
        expect(() => redactUrlQuery(candidate)).not.toThrow()
        expect(typeof redactUrlQuery(candidate)).toBe('string')
      })
    )
  })

  it('never leaks a sensitive value', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9]{6,20}$/), (secretValue) => {
        expect(redactUrlQuery(`https://h.example/p?a=1&token=${secretValue}&b=2`)).not.toContain(secretValue)
      })
    )
  })
})

describe('credential names and positions found in the 0.2.2 verification', () => {
  it.each([
    'session_key', 'sess', 'otp_code', 'otpCode', 'verification_code', 'passcode', 'pin', 'userPin', 'jsessionid', 'phpsessid', 'auth_key', 'authkey',
    'auth_code', 'subscription-key', 'app_key', 'user_key', 'x-functions-key', 'license_key', 'encryption_key', 'oauth_verifier', 'code_verifier', 'SAMLRequest'
  ])('redacts the query parameter %s', (name) => {
    expect(redactUrlQuery(`/p?${name}=SEKRET&page=2`)).toBe(`/p?${name}=[redacted]&page=2`)
  })

  it.each(['sort_key', 'partition_key', 'footprint', 'spinner', 'sessions', 'tokens', 'monkey', 'laptop', 'page'])('keeps the harmless parameter %s', (name) => {
    expect(redactUrlQuery(`/p?${name}=kept`)).toBe(`/p?${name}=kept`)
  })

  it('redacts semicolon separated, path and nested parameters', () => {
    expect(redactUrlQuery('/p?a=1;token=SEKRET;rest;b=2')).toBe('/p?a=1;token=[redacted];b=2')
    expect(redactUrlQuery('/shop;jsessionid=SEKRET/cart?x=1')).toBe('/shop;jsessionid=[redacted]/cart?x=1')
    expect(redactUrlQuery(`/login?next=${encodeURIComponent('https://x/?token=SEKRET&a=1')}`)).toBe(`/login?next=${encodeURIComponent('https://x/?token=[redacted]&a=1')}`)
    expect(redactUrlQuery('/login?next=%2Fhome%3Fpage%3D2')).toBe('/login?next=%2Fhome%3Fpage%3D2')
  })

  it('redacts parameters behind a quote, an encoded ampersand or a fragment route, and credentials in URLs', () => {
    expect(redactHeaders({ referer: "https://i/t?token=ab'SEKRET" }).headers.referer).toBe('https://i/t?token=[redacted]')
    expect(redactHeaders({ referer: 'https://user:SEK@RET@host/x' }).headers.referer).toBe('https://[redacted]@host/x')
    expect(redactUrlQuery('/p?q=1%26token%3DSEKRET')).toBe(`/p?q=${encodeURIComponent('1&token=[redacted]')}`)
    expect(redactUrlQuery('https://api/#/cb?code=SEKRET')).toBe('https://api/#/cb?code=[redacted]')
    expect(redactTextWithUrls('fetch https://api/x?key=SEKRET failed')).toBe('fetch https://api/x?key=[redacted] failed')
    expect(toSpanError(new Error('GET https://api/x?token=SEKRET failed')).message).not.toContain('SEKRET')
  })

  it.each(['x-auth-key', 'ocp-apim-subscription-key', 'x-functions-key', 'x-access-key', 'x-master-key', 'x-otp', 'x-user-pass'])('redacts the header %s', (name) => {
    expect(redactHeaders({ [name]: 'SEKRET' }).headers[name]).toBe('[redacted]')
  })

  it('keeps headers that only look similar', () => {
    const headers = { 'sec-websocket-key': 'a', 'idempotency-key': 'b', 'content-type': 'text/html; charset=utf-8' }
    expect(redactHeaders(headers).headers).toEqual(headers)
  })
})
