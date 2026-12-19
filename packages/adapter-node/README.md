# @apiscope/adapter-node

[![npm](https://img.shields.io/npm/v/@apiscope/adapter-node.svg)](https://www.npmjs.com/package/@apiscope/adapter-node) [![license](https://img.shields.io/npm/l/@apiscope/adapter-node.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

The Node.js runtime shared by the apiscope adapters for Next.js, Express, Fastify and NestJS: the connection to the collector, request context, and capture of database queries and outbound `fetch` calls.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** Usually not. Install the adapter for your framework ([Next.js](https://www.npmjs.com/package/@apiscope/next), [Express](https://www.npmjs.com/package/@apiscope/express), [Fastify](https://www.npmjs.com/package/@apiscope/fastify), [NestJS](https://www.npmjs.com/package/@apiscope/nestjs), [Hono](https://www.npmjs.com/package/@apiscope/hono)) and the [`apiscope`](https://www.npmjs.com/package/apiscope) CLI; they pull this package in for you. Use it directly only to build an adapter for another Node.js framework.

## What it does

- **Connection.** Streams recorded requests to the collector over a WebSocket and reconnects on its own. An unreachable collector never affects your app.
- **Request context.** Keeps track of which request is running with `AsyncLocalStorage`, so queries and calls are attached to the right request.
- **Outbound calls.** Records every `fetch` and undici request through `diagnostics_channel`.
- **Databases.** Records queries made with `pg`, `mysql2` (callback and promise API), `better-sqlite3`, `mongodb` and Prisma (through `@prisma/instrumentation`). Drivers that are not installed are skipped. Repeated identical queries in one request are flagged as N+1 in the dashboard.
- **CPU profiles.** Answers profile requests from the dashboard's System area.

## Build an adapter

```ts
import { createAdapterRuntime, subscribeUndici, type AdapterOptions } from '@apiscope/adapter-node'

export function myFrameworkAdapter(options: AdapterOptions) {
  const runtime = createAdapterRuntime('my-framework', options)
  runtime.start()
  subscribeUndici(runtime)
  return runtime
}
```

`createAdapterRuntime` applies the shared options (`appName`, `capture`, `collectorUrl`, `enabled`, `additionalRedactedHeaders`, `additionalRedactedQueryParams`, `ingestToken`) and switches itself off when `NODE_ENV=production`. See the [Express adapter source](https://github.com/marcelbaklouti/apiscope/tree/main/packages/express/src) for a complete example.

## Compatibility

Node.js 24 or later. Database drivers are optional peers: `better-sqlite3` 12 or 13, and whichever of `pg`, `mysql2`, `mongodb` and Prisma your app already uses.

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
