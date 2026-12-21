# @apiscope/collector

[![npm](https://img.shields.io/npm/v/@apiscope/collector.svg)](https://www.npmjs.com/package/@apiscope/collector) [![license](https://img.shields.io/npm/l/@apiscope/collector.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

The apiscope collector: receives requests from adapters and OpenTelemetry, stores them, serves the dashboard and its API, runs load tests and powers `apiscope ci`.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** Usually not. Run it through the [`apiscope`](https://www.npmjs.com/package/apiscope) CLI (`apiscope dev` locally, `apiscope serve` as a shared backend). Use the package directly to embed a collector in your own process or tests.

## What it does

| Part | Dev default | Production option |
| --- | --- | --- |
| Storage (`SpanStore`) | SQLite ring buffer | ClickHouse via [`@apiscope/store-clickhouse`](https://www.npmjs.com/package/@apiscope/store-clickhouse) |
| Ingest auth | none, loopback only | per-app tokens, optional mutual TLS |
| Dashboard auth | none, loopback only | password, OIDC or a trusted proxy header |
| Live updates | in-process | Valkey pub/sub, for several replicas |
| Shared state (login limits, sessions, load-run lock) | in-process | Valkey |
| Sampling | keep everything | tail sampling that always keeps errors and slow requests |

It also accepts and exports OTLP (HTTP and gRPC), serves the dashboard as static files, computes insights with [`@apiscope/advisor`](https://www.npmjs.com/package/@apiscope/advisor) and runs load tests in worker threads with [`@apiscope/load`](https://www.npmjs.com/package/@apiscope/load).

## Embed a collector

```ts
import { createCollector } from '@apiscope/collector'

const collector = createCollector({ dbPath: '.apiscope/spans.db', port: 4620 })
const { host, port } = await collector.listen()

const latest = await collector.store.recentSpans(10)

await collector.close()
```

Use `dbPath: ':memory:'` and `port: 0` in tests. `close()` disconnects adapters and dashboard tabs and finishes within a few seconds.

## Safe by default

- Binds to `127.0.0.1` and checks `Host` and `Origin`, so other websites can't read data or start load tests.
- Load tests only target localhost unless hosts are listed in `load.allowRemoteHosts`; rate, concurrency, duration and target counts are capped.
- Request bodies above `maxBodyBytes` (8 MB) are refused, and every field, list and nesting depth in received data has a limit.
- Data is kept per app: an app can't overwrite another app's requests, and figures and insights are computed for each app.

## Store conformance suite

`@apiscope/collector/testing` exports the conformance suite every `SpanStore` must pass. Run it against your own store to make sure it behaves like SQLite and ClickHouse.

## Compatibility

Node.js 24 or later.

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
