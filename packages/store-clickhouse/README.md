# @apiscope/store-clickhouse

[![npm](https://img.shields.io/npm/v/@apiscope/store-clickhouse.svg)](https://www.npmjs.com/package/@apiscope/store-clickhouse) [![license](https://img.shields.io/npm/l/@apiscope/store-clickhouse.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

ClickHouse storage for a self-hosted apiscope collector, for staging or production traffic at scale.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** Only if you self-host apiscope with ClickHouse. For local development the built-in SQLite storage needs no setup.

## Set up

Install it next to the CLI and point the collector at ClickHouse in `apiscope.config.ts`:

```bash
npm install apiscope @apiscope/store-clickhouse
```

```ts
import { defineConfig } from 'apiscope'

export default defineConfig({
  collector: {
    storage: {
      driver: 'clickhouse',
      url: 'env:APISCOPE_CLICKHOUSE_URL',
      username: 'env:APISCOPE_CLICKHOUSE_USER',
      password: 'env:APISCOPE_CLICKHOUSE_PASSWORD',
      retentionDays: 30
    }
  }
})
```

```bash
npx apiscope serve
```

Values written as `env:NAME` are read from the environment and `file:/path` from a file, so secrets stay out of the config. The tables are created on first start and upgraded by newer versions, so the database user needs `CREATE` and `ALTER` rights.

## How it stores data

- `MergeTree` tables with a `TTL`, so data expires `retentionDays` after it arrived.
- Newest-first queries read a recent time window first, skip indexes and a projection serve route statistics.
- Measured in 0.2.0 with 100 million stored requests and 300 million child spans: dashboard queries in 20 to 70 ms. Details in the [performance report](https://github.com/marcelbaklouti/apiscope/blob/main/docs/analysis/performance.md).

It passes the same conformance suite as the SQLite store, so every dashboard view, insight and CI feature works the same.

## Run it

Docker Compose and a Helm chart with ClickHouse, Valkey and authentication are in [`deploy/`](https://github.com/marcelbaklouti/apiscope/tree/main/deploy).

## Compatibility

Tested with ClickHouse 24.8. Node.js 24 or later.

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
