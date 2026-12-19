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

describe('HAR import', () => {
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
