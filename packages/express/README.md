# @apiscope/express

[![npm](https://img.shields.io/npm/v/@apiscope/express.svg)](https://www.npmjs.com/package/@apiscope/express) [![license](https://img.shields.io/npm/l/@apiscope/express.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

See every request your Express API handles: timing, database queries, outbound calls and errors, live in a local dashboard.

This is the Express adapter for [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget your API. It runs on your machine, needs no account and sends no data anywhere.

![The apiscope dashboard: a live latency scope and a ranked list of problems found in your traffic](https://raw.githubusercontent.com/marcelbaklouti/apiscope/main/docs/screenshots/insights.png)

## Install and set up

```bash
npm install @apiscope/express
```

```ts
import express from 'express'
import { apiscopeErrorHandler, apiscopeExpress } from '@apiscope/express'

const app = express()

app.use(apiscopeExpress({ appName: 'api' }))

app.get('/users/:id', (request, response) => {
  response.json({ id: request.params.id })
})

app.use(apiscopeErrorHandler())
```

Put `apiscopeExpress()` before your routes and `apiscopeErrorHandler()` after them. The error handler records thrown errors with their stack trace and passes them on to your own error handler unchanged.

Install it as a regular dependency, not `-D`: your app imports it at runtime.

## Start the collector

The adapter sends data to the apiscope collector. Start it in your project folder and leave it running:

```bash
npx apiscope dev
```

The dashboard opens at http://127.0.0.1:4620. Start your app and send it a request; it shows up right away.

## What you get

- Every request with method, route pattern, path, status, duration, headers and (with `capture: 'full'`) bodies.
- The database queries made inside each request (`pg`, `mysql2`, `better-sqlite3`, `mongodb`, Prisma) and every outbound `fetch`, drawn as a waterfall. Repeated queries are flagged as N+1.
- Thrown errors with their stack trace, linked to your editor.
- The routes your app defines, read from the framework itself.

## How it behaves

- **Never in your way.** The adapter never throws into your app or blocks a response. Data is sent in the background after the response has gone out.
- **No collector, no cost.** If the collector is not running, the adapter does nothing. Start it any time and data starts flowing.
- **Off in production.** With `NODE_ENV=production` the adapter switches itself off unless you turn it on explicitly.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `appName` | required | Name shown in the dashboard. Use one name per service. |
| `capture` | `'headers'` | `'none'` records timing and status only, `'headers'` adds headers, `'full'` adds request and response bodies (capped at 64 KB each). |
| `collectorUrl` | `ws://127.0.0.1:4620` | Where to send data. Also read from `APISCOPE_COLLECTOR_URL`. |
| `enabled` | on, off when `NODE_ENV=production` | Force the adapter on or off. `APISCOPE_ENABLED=true` and `APISCOPE_DISABLED=true` do the same without code changes. |
| `additionalRedactedHeaders` | `[]` | Header names to redact on top of the defaults. |
| `additionalRedactedQueryParams` | `[]` | Query parameter names to redact on top of the defaults. |
| `ingestToken` | none | Token for a self-hosted collector that requires one. Also read from `APISCOPE_INGEST_TOKEN`. |
| `allowInsecureTransport` | `false` | With an ingest token, the adapter sends nothing over plaintext `ws://` or `http://` to a remote host. Set this, or `APISCOPE_ALLOW_INSECURE_TRANSPORT=true`, if the network is trusted. |

Credential headers (`authorization`, `cookie`, API keys, and any name containing `token`, `secret`, `session` or similar) and secret query parameters are always redacted before anything leaves your process.

## Compatibility

Express 5. Node.js 24 or later.

## Related packages

| Package | What it is |
| --- | --- |
| [`apiscope`](https://www.npmjs.com/package/apiscope) | The CLI: collector, dashboard, load tests, CI |
| [`@apiscope/next`](https://www.npmjs.com/package/@apiscope/next) | Next.js adapter |
| [`@apiscope/fastify`](https://www.npmjs.com/package/@apiscope/fastify) | Fastify adapter |
| [`@apiscope/nestjs`](https://www.npmjs.com/package/@apiscope/nestjs) | NestJS adapter |
| [`@apiscope/hono`](https://www.npmjs.com/package/@apiscope/hono) | Hono adapter for Node, Bun, Deno and Edge |

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
