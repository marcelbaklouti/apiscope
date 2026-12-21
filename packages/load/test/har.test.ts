import { describe, expect, it } from 'vitest'
import type { RequestSpan } from '@apiscope/core'
import { spansFromHar, spansToHar, type HarLog } from '../src/har'

const span: RequestSpan = {
  id: 's1',
  traceId: 't',
  method: 'POST',
  routePattern: '/orders',
  actualPath: '/orders?source=web',
  statusCode: 201,
  timing: { start: Date.UTC(2026, 0, 1), ttfb: 12, duration: 40 },
  framework: 'express',
  runtime: 'node',
  request: { headers: { 'content-type': 'application/json', authorization: '[redacted]' }, body: '{"qty":2}', truncated: false, redactedHeaders: ['authorization'] },
  response: { headers: { 'content-type': 'application/json' }, body: '{"id":7}', truncated: false, redactedHeaders: [] }
}

describe('HAR export', () => {
  it('writes a valid HAR 1.2 log with query string, headers and bodies', () => {
    const har = spansToHar([span], { baseUrl: 'http://localhost:3000', creatorVersion: '0.2.0' })
    expect(har.log.version).toBe('1.2')
    expect(har.log.creator).toEqual({ name: 'apiscope', version: '0.2.0' })
    const entry = har.log.entries[0]
    expect(entry?.request.url).toBe('http://localhost:3000/orders?source=web')
    expect(entry?.request.method).toBe('POST')
    expect(entry?.request.queryString).toEqual([{ name: 'source', value: 'web' }])
    expect(entry?.request.headers).toContainEqual({ name: 'authorization', value: '[redacted]' })
    expect(entry?.request.postData).toEqual({ mimeType: 'application/json', text: '{"qty":2}' })
    expect(entry?.response.status).toBe(201)
    expect(entry?.response.content).toEqual({ size: 8, mimeType: 'application/json', text: '{"id":7}' })
    expect(entry?.time).toBe(40)
    expect(entry?.startedDateTime).toBe('2026-01-01T00:00:00.000Z')
    expect(entry?.timings.wait).toBe(12)
  })
})

describe('HAR export of hostile spans', () => {
  it('keeps the export working and the host fixed for paths that parse as another authority', () => {
    const paths = ['//x:abc', '//attacker.example/x', '/\\\\attacker.example/x', 'http://attacker.example/x', '/ok']
    const har = spansToHar(paths.map((actualPath) => ({ ...span, actualPath })), { baseUrl: 'http://localhost:3000', creatorVersion: '0' })
    expect(har.log.entries).toHaveLength(5)
    expect(har.log.entries.map((entry) => new URL(entry.request.url).host)).toEqual(Array.from({ length: 5 }, () => 'localhost:3000'))
    expect(har.log.entries.at(-1)?.request.url).toBe('http://localhost:3000/ok')
  })

  it('skips spans that cannot be exported and says how many', () => {
    const broken = { ...span, timing: { start: 1e300, ttfb: null, duration: 1 } }
    const har = spansToHar([broken, span], { baseUrl: 'http://localhost:3000', creatorVersion: '0' })
    expect(har.log.entries).toHaveLength(1)
    expect(har.log.comment).toBe('1 captured request could not be exported')
    expect(spansToHar([span], { baseUrl: 'http://localhost:3000', creatorVersion: '0' }).log).not.toHaveProperty('comment')
  })
})

describe('HAR import', () => {
  it('redacts credentials in query strings and ignores malformed bodies', () => {
    const [exported] = spansToHar([span], { baseUrl: 'http://localhost:3000', creatorVersion: '0' }).log.entries
    if (exported === undefined) throw new Error('no entry')
    const url = `http://localhost:3000/export?access_token=hunter2&page=2&note=${'n'.repeat(3000)}`
    const entry = { ...exported, request: { ...exported.request, url, postData: { mimeType: 'x', text: 7 as never } } }
    const spans = spansFromHar({ log: { version: '1.2', creator: { name: 'b', version: '1' }, entries: [entry] } }, { origin: 'http://localhost:3000' })
    expect(spans[0]?.actualPath).toBe(`/export?access_token=[redacted]&page=2&note=${'n'.repeat(3000)}`)
    expect(spans[0]?.request?.body).toBeUndefined()
  })

  it('turns entries of one origin into spans and skips other origins and static assets', () => {
    const har: HarLog = {
      log: {
        version: '1.2',
        creator: { name: 'browser', version: '1' },
        entries: [
          {
            startedDateTime: '2026-01-01T00:00:00.000Z',
            time: 25,
            request: { method: 'GET', url: 'http://localhost:3000/api/items?page=2', httpVersion: 'HTTP/1.1', headers: [{ name: 'Accept', value: 'application/json' }], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
            response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [], cookies: [], content: { size: 0, mimeType: 'application/json' }, redirectURL: '', headersSize: -1, bodySize: 0 },
            cache: {},
            timings: { send: 0, wait: 20, receive: 5 }
          },
          {
            startedDateTime: '2026-01-01T00:00:01.000Z',
            time: 5,
            request: { method: 'GET', url: 'http://localhost:3000/assets/app.js', httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
            response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [], cookies: [], content: { size: 0, mimeType: 'text/javascript' }, redirectURL: '', headersSize: -1, bodySize: 0 },
            cache: {},
            timings: { send: 0, wait: 4, receive: 1 }
          },
          {
            startedDateTime: '2026-01-01T00:00:02.000Z',
            time: 30,
            request: { method: 'POST', url: 'https://cdn.example.com/track', httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
            response: { status: 204, statusText: '', httpVersion: 'HTTP/1.1', headers: [], cookies: [], content: { size: 0, mimeType: '' }, redirectURL: '', headersSize: -1, bodySize: 0 },
            cache: {},
            timings: { send: 0, wait: 30, receive: 0 }
          }
        ]
      }
    }
    const spans = spansFromHar(har, { origin: 'http://localhost:3000' })
    expect(spans).toHaveLength(1)
    expect(spans[0]).toEqual(
      expect.objectContaining({ method: 'GET', actualPath: '/api/items?page=2', routePattern: null, statusCode: 200, framework: 'har' })
    )
    expect(spans[0]?.timing.duration).toBe(25)
    expect(spans[0]?.request?.headers).toEqual({ accept: 'application/json' })
  })

  it('rejects input that is not a HAR log', () => {
    expect(() => spansFromHar({} as HarLog, { origin: 'http://localhost:3000' })).toThrow(/HAR/)
  })
})
