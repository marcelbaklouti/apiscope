# @apiscope/hono

[![npm](https://img.shields.io/npm/v/@apiscope/hono.svg)](https://www.npmjs.com/package/@apiscope/hono) [![license](https://img.shields.io/npm/l/@apiscope/hono.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

See every request your Hono API handles, on Node.js, Bun, Deno, Cloudflare Workers and other Edge runtimes: timing, status, headers and errors, live in a local dashboard.

This is the Hono adapter for [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget your API. It runs on your machine, needs no account and sends no data anywhere.

![The apiscope dashboard: a live latency scope and a ranked list of problems found in your traffic](https://raw.githubusercontent.com/marcelbaklouti/apiscope/main/docs/screenshots/insights.png)

## Install and set up

```bash
npm install @apiscope/hono
```

```ts
import { Hono } from 'hono'
import { apiscopeHono } from '@apiscope/hono'

const app = new Hono()

apiscopeHono(app, { appName: 'edge-api' })

app.get('/users/:id', (c) => c.json({ id: c.req.param('id') }))

export default app
```

Call `apiscopeHono()` before you define your routes. It returns a handle with `enabled` and `shutdown()`; call `await handle.shutdown()` on Node.js, Bun or Deno to send the last requests before the process exits.

Install it as a regular dependency, not `-D`: your app imports it at runtime.

## Start the collector

The adapter sends data to the apiscope collector. Start it in your project folder and leave it running:

```bash
npx apiscope dev
```

The dashboard opens at http://127.0.0.1:4620. Start your app and send it a request; it shows up right away.

On Cloudflare Workers or another remote Edge platform, the collector has to be reachable from there: point `collectorUrl` at a [self-hosted collector](https://github.com/marcelbaklouti/apiscope#self-hosting-for-production) and set an `ingestToken`.

## What you get

- Every request with method, route pattern, path, status, duration, headers and (with `capture: 'full'`) bodies.
- Thrown errors with their stack trace. `HTTPException`s are recorded with their real status; only server errors (5xx) are recorded as errors.
- The routes your app defines, read from Hono itself.

Database queries and outbound `fetch` calls are not recorded by this package. It uses only Web APIs and imports no `node:` module, so it runs everywhere Hono runs. For database and `fetch` capture on Node.js, use the adapter for your framework there.

## How it behaves

- **Never in your way.** The adapter never throws into your app or blocks a response.
- **Fits the runtime.** On Workers and other platforms with `waitUntil`, each request's data is sent right after the response (`mode: 'immediate'`). Elsewhere it is batched (`mode: 'batch'`). The adapter picks the mode for you.
- **No collector, no cost.** If the collector is not reachable, requests are not affected.
- **Off in production.** With `NODE_ENV=production` the adapter switches itself off unless you turn it on explicitly.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `appName` | required | Name shown in the dashboard. Use one name per service. |
| `capture` | `'headers'` | `'none'` records timing and status only, `'headers'` adds headers, `'full'` adds request and response bodies (capped at 64 KB each). |
| `collectorUrl` | `http://127.0.0.1:4620` | Where to send data. Also read from `APISCOPE_COLLECTOR_URL`. |
| `mode` | picked per runtime | `'immediate'` sends each request with `waitUntil`, `'batch'` collects requests and sends them together. |
| `enabled` | on, off when `NODE_ENV=production` | Force the adapter on or off. `APISCOPE_ENABLED=true` and `APISCOPE_DISABLED=true` do the same without code changes. |
| `additionalRedactedHeaders` | `[]` | Header names to redact on top of the defaults. |
| `additionalRedactedQueryParams` | `[]` | Query parameter names to redact on top of the defaults. |
| `ingestToken` | none | Token for a self-hosted collector that requires one. Also read from `APISCOPE_INGEST_TOKEN`. |
| `allowInsecureTransport` | `false` | With an ingest token, the adapter sends nothing over plaintext `ws://` or `http://` to a remote host. Set this, or `APISCOPE_ALLOW_INSECURE_TRANSPORT=true`, if the network is trusted. |

Credential headers (`authorization`, `cookie`, API keys, and any name containing `token`, `secret`, `session` or similar) and secret query parameters are always redacted before anything leaves your process.

## Compatibility

Hono 4.8 and later, and Hono 5. Runs on Node.js 24 or later, Bun, Deno, Cloudflare Workers and other Web-standard runtimes.

## Related packages

| Package | What it is |
| --- | --- |
| [`apiscope`](https://www.npmjs.com/package/apiscope) | The CLI: collector, dashboard, load tests, CI |
| [`@apiscope/next`](https://www.npmjs.com/package/@apiscope/next) | Next.js adapter |
| [`@apiscope/express`](https://www.npmjs.com/package/@apiscope/express) | Express adapter |
| [`@apiscope/fastify`](https://www.npmjs.com/package/@apiscope/fastify) | Fastify adapter |
| [`@apiscope/nestjs`](https://www.npmjs.com/package/@apiscope/nestjs) | NestJS adapter |

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
