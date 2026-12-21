import { bodyContainsSecret, redactSecretQueryValues } from '../src/secret-content'
import { describe, expect, it } from 'vitest'
import type { RequestSpan } from '@apiscope/core'
import { generateScenario } from '../src/generate'

function span(method: string, route: string, path: string, startMs: number, duration: number): RequestSpan {
  return {
    id: `${method}-${path}-${startMs}`,
    traceId: 't',
    method,
    routePattern: route,
    actualPath: path,
    statusCode: 200,
    timing: { start: startMs, ttfb: null, duration },
    framework: 'express',
    runtime: 'node'
  }
}

describe('generateScenario', () => {
  it('derives weighted targets, rate and p95 budget from spans', () => {
    const base = 1_700_000_000_000
    const spans: RequestSpan[] = []
    for (let index = 0; index < 30; index += 1) spans.push(span('GET', '/users/:id', `/users/${index}`, base + index * 100, 10 + index))
    for (let index = 0; index < 10; index += 1) spans.push(span('POST', '/orders', '/orders', base + index * 300, 40))

    const result = generateScenario({ spans, baseUrl: 'http://localhost:3000', durationMs: 60000, shape: 'steady' })

    expect(result.observed.totalRequests).toBe(40)
    expect(result.scenario.targets.length).toBe(2)
    const usersTarget = result.scenario.targets.find((target) => target.path.startsWith('/users/'))!
    expect(usersTarget.method).toBe('GET')
    expect((usersTarget.weight ?? 0) > 0).toBe(true)
    expect(result.scenario.model.kind).toBe('open')
    const firstPhaseRps = result.scenario.model.kind === 'open' ? result.scenario.model.phases[0]?.rps : undefined
    expect(firstPhaseRps).toBeGreaterThan(0)
    const usersBudget = result.assertions.perRoute?.find((entry) => entry.pattern === '/users/:id')
    expect((usersBudget?.maxP95Ms ?? 0) > 0).toBe(true)
  })

  it('keeps content negotiation headers and labels targets by route with per-target budgets', () => {
    const base = Date.now()
    const withHeaders: RequestSpan = {
      ...span('POST', '/orders/:id', '/orders/7', base, 30),
      request: { headers: { 'content-type': 'application/json', accept: 'application/json', 'x-trace': 'abc' }, body: '{"qty":1}' } as never
    }
    const generated = generateScenario({ spans: [withHeaders], baseUrl: 'http://127.0.0.1:3000' })
    const target = generated.scenario.targets[0]
    expect(target?.headers).toEqual({ 'content-type': 'application/json', accept: 'application/json' })
    expect(target?.label).toBe('POST /orders/:id')
    expect(generated.assertions.targets?.['POST /orders/:id']?.p95MaxMs).toBe(30)
  })

  it('omits bodies that contain secret-looking fields', () => {
    const base = Date.now()
    const bodies = ['{"user":{"password":"hunter2"}}', 'username=a&api_key=xyz', '{"accessToken":"abc"}']
    for (const body of bodies) {
      const withSecret: RequestSpan = { ...span('POST', '/login', '/login', base, 12), request: { body } as never }
      const generated = generateScenario({ spans: [withSecret], baseUrl: 'http://127.0.0.1:3000' })
      expect(generated.scenario.targets[0]?.body, body).toBeUndefined()
    }
    const harmless: RequestSpan = { ...span('POST', '/items', '/items', base, 12), request: { body: '{"name":"widget"}' } as never }
    expect(generateScenario({ spans: [harmless], baseUrl: 'http://127.0.0.1:3000' }).scenario.targets[0]?.body).toBe('{"name":"widget"}')
  })

  it('includes a body only for methods that carried one', () => {
    const base = 1_700_000_000_000
    const withBody: RequestSpan = { ...span('QUERY', '/search', '/search', base, 12), request: { body: '{"q":"x"}' } as never }
    const result = generateScenario({ spans: [withBody], baseUrl: 'http://localhost:3000' })
    const target = result.scenario.targets[0]!
    expect(target.method).toBe('QUERY')
    expect(target.body).toBe('{"q":"x"}')
  })

  it('omits secret-bearing bodies whatever their format and reports them', () => {
    const base = Date.now()
    const bodies = [
      '------Boundary\r\nContent-Disposition: form-data; name="email"\r\n\r\na@b.c\r\n------Boundary\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n------Boundary--',
      '------Boundary\r\nContent-Disposition: form-data; name="pw"\r\n\r\nhunter2\r\n------Boundary--',
      '<?xml version="1.0"?><login><user>a</user><password>hunter2</password></login>',
      '<?xml version="1.0"?><login><ns:pw>hunter2</ns:pw></login>',
      JSON.stringify('username=a&password=hunter2'),
      JSON.stringify('username=a&pwd=hunter2'),
      JSON.stringify(JSON.stringify({ password: 'hunter2' })),
      '{"user":"a","pwd":"hunter2"}',
      '{"user":"a","pw":"hunter2"}',
      '{"payload":"{\\"pw\\":\\"hunter2\\"}"}',
      '{"payload":"user=a&pw=hunter2"}',
      '{"query":"mutation { login(user: \\"a\\", pw: \\"hunter2\\") { id } }"}',
      '{"p\\u0061ssword":"hunter2"}',
      'user=a&p%61ssword=hunter2',
      'user=a&pwd=hunter2',
      '{"value":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"}',
      '{"value":"Bearer abcdef"}',
      '{"user":"a","password":"hunter2'
    ]
    for (const body of bodies) {
      const withSecret: RequestSpan = { ...span('POST', '/login', '/login', base, 12), request: { body } as never }
      const generated = generateScenario({ spans: [withSecret], baseUrl: 'http://127.0.0.1:3000' })
      expect(generated.scenario.targets[0]?.body, body).toBeUndefined()
      expect(generated.omittedBodies, body).toEqual(['POST /login'])
    }
  })

  it('keeps harmless bodies in every format', () => {
    const base = Date.now()
    const bodies = [
      '{"name":"widget","tags":["a","b"],"quantity":2}',
      '{"note":"please ring the bell: twice"}',
      'name=widget&quantity=2',
      '<?xml version="1.0"?><item><name>widget</name></item>',
      '------Boundary\r\nContent-Disposition: form-data; name="title"\r\n\r\nwidget\r\n------Boundary--',
      '"plain text"',
      '42'
    ]
    for (const body of bodies) {
      const harmless: RequestSpan = { ...span('POST', '/items', '/items', base, 12), request: { body } as never }
      const generated = generateScenario({ spans: [harmless], baseUrl: 'http://127.0.0.1:3000' })
      expect(generated.scenario.targets[0]?.body, body).toBe(body)
      expect(generated.omittedBodies, body).toBeUndefined()
    }
  })

  it('tests a long body without separators in linear time', () => {
    const body = 'a'.repeat(1_000_000)
    const large: RequestSpan = { ...span('POST', '/items', '/items', Date.now(), 12), request: { body } as never }
    const startedAt = performance.now()
    generateScenario({ spans: [large], baseUrl: 'http://127.0.0.1:3000' })
    expect(performance.now() - startedAt).toBeLessThan(1000)
  })

  it('redacts secret query values in paths, labels and budgets', () => {
    const base = Date.now()
    const spans = [
      { ...span('GET', '', '/export?access_token=hunter2&page=2', base, 10), routePattern: null },
      { ...span('GET', '', '/pay?cvv=hunter2&iban=hunter2', base, 10), routePattern: null },
      span('GET', '/items', '/items?user[pw]=hunter2&page=3', base, 10)
    ]
    const generated = generateScenario({ spans, baseUrl: 'http://127.0.0.1:3000' })
    expect(JSON.stringify(generated)).not.toContain('hunter2')
    expect(generated.scenario.targets.map((target) => target.path)).toEqual([
      '/export?access_token=[redacted]&page=2',
      '/pay?cvv=[redacted]&iban=[redacted]',
      '/items?user[pw]=[redacted]&page=3'
    ])
  })
})

describe('secrets found in the 0.2.2 verification', () => {
  it.each([
    'user=a&pin=4711', 'pin=4711&user=a', 'user_pin=4711&a=b', '<pin>4711</pin>', '{"a":1}\n{"pin":"4711"}', 'mutation { login(pin:"4711") { ok } }',
    '--x\r\nContent-Disposition: form-data; name="pin"\r\n\r\n4711\r\n--x--'
  ])('treats %j as a body with a secret', (body) => {
    expect(bodyContainsSecret(body)).toBe(true)
  })

  it.each([
    ['/x?sess=SEKRET', '/x?sess=[redacted]'],
    ['/x?k=eyJhbGciOiJIUzI1NiJ9.abc.def', '/x?k=[redacted]'],
    ['/reset/eyJhbGciOiJIUzI1NiJ9.abc.def/confirm', '/reset/[redacted]/confirm'],
    ['/x;jsessionid=SEKRET', '/x;jsessionid=[redacted]'],
    ['/products/12?page=2', '/products/12?page=2']
  ])('rewrites %s', (path, expected) => {
    expect(redactSecretQueryValues(path)).toBe(expected)
  })
})
