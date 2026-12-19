# @apiscope/core

[![npm](https://img.shields.io/npm/v/@apiscope/core.svg)](https://www.npmjs.com/package/@apiscope/core) [![license](https://img.shields.io/npm/l/@apiscope/core.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

The shared contract of apiscope: the request data model, the versioned wire protocol between adapters and the collector, redaction and the span buffer. No runtime dependencies.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** Usually not. Install the adapter for your framework ([Next.js](https://www.npmjs.com/package/@apiscope/next), [Express](https://www.npmjs.com/package/@apiscope/express), [Fastify](https://www.npmjs.com/package/@apiscope/fastify), [NestJS](https://www.npmjs.com/package/@apiscope/nestjs), [Hono](https://www.npmjs.com/package/@apiscope/hono)) and the [`apiscope`](https://www.npmjs.com/package/apiscope) CLI; they pull this package in for you. Use it directly only if you write your own adapter or tooling that talks to the collector.

## What is inside

| Area | Exports | What it does |
| --- | --- | --- |
| Data model | `RequestSpan`, `ChildSpan` (`FetchChildSpan`, `DbChildSpan`), `RouteRegistryEntry` | One recorded request, the database queries and outbound calls inside it, and a route an app defines |
| Wire protocol | `encodeWireMessage`, `decodeWireMessage`, `PROTOCOL_VERSION` | Messages between adapters and the collector. Decoding is strict and returns `{ ok: false, error }` with an actionable message instead of throwing, including on a version mismatch |
| Validation | `validateRequestSpan`, `validateChildSpan`, `validateRouteRegistryEntry` | Check untrusted input field by field |
| Redaction | `redactHeaders`, `redactUrlQuery`, `capBody`, `buildCapturedPayload` | Remove secrets from headers and query strings, cap bodies at 64 KB |
| Buffering | `SpanBuffer` | Holds spans until they are sent, drops the oldest when full and counts what it dropped |
| Trace context | `formatTraceparent`, `parseTraceparent`, `newTraceId`, `newSpanId` | W3C `traceparent` ids |
| Environment | `isAdapterEnabled`, `resolveCollectorUrl` | The rules every adapter uses for `NODE_ENV`, `APISCOPE_ENABLED`, `APISCOPE_DISABLED` and `APISCOPE_COLLECTOR_URL` |

## Example

```ts
import { decodeWireMessage, encodeWireMessage, PROTOCOL_VERSION } from '@apiscope/core'

const payload = encodeWireMessage({
  type: 'registry-update',
  protocolVersion: PROTOCOL_VERSION,
  routes: [{ method: 'GET', pattern: '/users/:id' }]
})

const decoded = decodeWireMessage(payload)
if (!decoded.ok) console.error(decoded.error)
```

HTTP methods are free-form tokens everywhere, including `QUERY`; there is no method allowlist.

## Compatibility

ESM and CommonJS, with TypeScript types. No `node:` imports, so it runs on Node.js, Bun, Deno and Edge runtimes.

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
