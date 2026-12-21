# Performance report (0.2.0)

This report compares apiscope 0.1.x (commit `3f49d7a`) with 0.2.0. All numbers come from the benchmarks in this repository. You can rerun them yourself; the commands are at the end.

The measurements were made for 0.2.0 and have not been repeated in full since. Two things changed in 0.2.2: storing a span in SQLite costs about 10 % more CPU time because of added safety checks, and the newest 200 spans from ClickHouse take about twice as long as in 0.2.1 (200 ms instead of 100 ms on 10 million spans, on a slower test setup than the one below). Route statistics are computed per app.

## Summary

| What | 0.1.x | 0.2.0 | Change |
|---|---|---|---|
| `GET /api/insights` (first computation) | 334 ms | 33 ms | 10x faster |
| `GET /api/insights` (repeat poll, no new data) | 334 ms | 0.4 ms | about 800x faster |
| `GET /api/route-stats` | 162 ms | 6.3 ms | 26x faster |
| `GET /api/routes` | 11.9 ms | 2.3 ms | 5x faster |
| `GET /api/dependencies` | 12.4 ms | 2.1 ms | 6x faster |
| `GET /api/spans.har?limit=1000` | 64 ms ¹ | 6.4 ms | 10x faster |
| `GET /api/spans?status=5xx&limit=1000` | 11.7 ms ¹ | 4.3 ms | 2.7x faster |
| Collector CPU per stored span (ingest) | 59–62 µs | 52–56 µs | about 10 % less |
| Adapter CPU per request in your app (Express) | 22.5 µs | 18.5 µs | 18 % less |
| Collector CPU per request it receives from an adapter | 30 µs | 26 µs | 13 % less |

¹ These endpoints are new in 0.2.0. The "before" number was measured on the first working version, before the optimizations below.

The dashboard's Now area polls (called Insights in 0.1.x) every 4 seconds. In 0.1.x that cost about 9 % of one CPU core for as long as the view was open, even with no traffic. In 0.2.0 it costs close to nothing until new requests come in, and about 1 % while traffic is flowing.

We did not reach a 100x speed-up everywhere, and this report does not claim one. Ingest was already limited by SQLite's own write cost, so the gains there are small. The largest gains are in the read paths the dashboard calls repeatedly, and in the ClickHouse store at large data volumes (next section), where most dashboard calls became 100x to 200x faster.

## Large data volumes

### ClickHouse with 100 million spans

This is the production setup: ClickHouse 24.8 in Docker on the same 4 vCPU machine, 100 million request spans plus 300 million child spans spread over 7 days, 3 apps and 20 routes. On disk that is 6.2 GiB for spans and 11.9 GiB for child spans (64 GiB uncompressed).

New spans keep arriving through the collector while the measurements run, as they would in production.

| Endpoint (p50) | 0.1.x schema and queries | 0.2.0 | Change |
|---|---|---|---|
| Newest 200 spans (`/api/spans?limit=200`) | 4,283 ms | 24 ms | 178x faster |
| Routes view (`/api/routes`) | 4,667 ms | 53 ms | 89x faster |
| Dependency graph (`/api/dependencies`) | 4,769 ms | 41 ms | 116x faster |
| Route statistics (`/api/route-stats`) | 1,182 ms | 20 ms | 59x faster |
| HAR export, 1,000 spans | 5,526 ms | 37 ms | 149x faster |
| Only 5xx responses, 1,000 spans | 4,670 ms | 34 ms | 137x faster |
| One span by id (`/api/spans/:id`) | 250 ms | 39 ms | 6x faster |
| Insights, first computation | 5,770 ms | 233 ms | 25x faster |
| Filter by route | 303 ms | 23 ms | 13x faster |
| Filter by app, newest match minutes old | not measured | 51 ms | |
| Slow requests only (`minDurationMs=1500`) | not measured | 68 ms | |
| Path search with no recent match (`q=`) | 882 ms ¹ | 67 ms | 13x faster |

¹ Measured after the other optimizations, before the path index was added.

Ingest into ClickHouse through the collector: 13,500 spans per second from one sending client. That costs 38 µs of collector CPU and 40 µs of ClickHouse CPU per span, not counting ClickHouse's background merges.

What changed in the ClickHouse store:

- **Newest-first queries read two columns first.** ClickHouse 24.8 reads every column of every row for `SELECT * … ORDER BY start_time DESC LIMIT n` and only then sorts. The store now first finds the newest ids using only `start_time` and `id`, then loads the full rows for just those ids.
- **Time windows that grow.** The id query first looks at the last minute, then the last 10 minutes, and so on up to all data, and stops as soon as it has enough rows. The result is identical to scanning everything, but the usual case touches only recent data.
- **Skip indexes:**
  - A minmax index on `start_time`. It works well because inside each route the data is already sorted by time.
  - A bloom filter on `id`, for opening one span.
  - An n-gram bloom filter on `actual_path`, for the path search. The path search now uses `LIKE` with `%`, `_` and `\` escaped, so those characters are matched literally.
- **A route statistics projection.** ClickHouse keeps count, error count and percentiles per route up to date during inserts and merges, so route statistics no longer read all rows.
- Existing tables get the indexes and the projection automatically when the collector starts. ClickHouse only builds them for new data, though. To build them for data that already exists, run once:

  ```sql
  ALTER TABLE apiscope.spans MATERIALIZE INDEX idx_spans_start_time;
  ALTER TABLE apiscope.spans MATERIALIZE INDEX idx_spans_id;
  ALTER TABLE apiscope.spans MATERIALIZE INDEX idx_spans_actual_path;
  ALTER TABLE apiscope.spans MATERIALIZE PROJECTION route_stats_by_app;
  ```

  For 100 million spans this took about 15 seconds in total.
- Extra disk space for the indexes: 180 MiB (id), 33 MiB (path) and 156 KiB (time) per 100 million spans.

### SQLite with 1 million spans

SQLite is the zero-setup store for local development. Its default keeps the newest 50,000 spans. We also tested it with `retentionRows` set to 1,000,000 (about 4.2 million child spans):

| | 50,000 spans | 1,000,000 spans |
|---|---|---|
| Ingest | 13,800 spans/s, 52 µs CPU per span | 7,300 spans/s, 90 µs CPU per span |
| `/api/route-stats` | 6.3 ms | 159 ms |
| Other endpoints | 1–7 ms | 2–8 ms |

Route statistics grow with the number of stored spans in SQLite. For more than a few hundred thousand spans, use the ClickHouse store.

### What we did not test

- **Billions of spans.** This test machine has 49 GB of free disk. 100 million spans with 300 million child spans already need 18 GiB, plus temporary space while ClickHouse merges data. We did not run a billion-span test and make no measured claim about it. The design avoids full scans for everything the dashboard calls: newest-first queries only read recent data, lookups by id or path use indexes, and route statistics come from a projection. So we expect those calls to depend on recent traffic rather than total size. That expectation is unverified.
- **Several collectors in parallel.** All numbers come from one collector process and one ClickHouse server.

## Test setup

- Machine: 4 vCPU Intel Xeon @ 2.30 GHz, Linux, Node.js 24.
- Store: SQLite file in WAL mode, filled to the full retention of 50,000 spans. Every new span therefore also deletes the oldest one.
- Spans: 20 routes, realistic request and response headers. Each span has 3 to 9 child spans (database queries and one outgoing `fetch`), and some routes contain an N+1 query pattern.
- Ingest: batches of 100 spans sent over HTTP.
- CPU numbers are the collector process alone. It runs in its own process, so the load generator's CPU is not counted.
- Latency numbers are the median (p50) of 20 requests.

## What changed

### Fewer database round trips

- `/api/routes`, `/api/dependencies` and `/api/insights` loaded every recent span one by one to read its child spans: 200 to 2,000 separate queries per call. A new store method, `childSpansByParentIds`, loads all of them in one query. It is implemented for SQLite and ClickHouse and covered by the shared store conformance tests.
- The HAR export loaded each span a second time. It now uses the result of the search directly.

### Better SQLite indexes

- Route percentiles (p50/p95/p99) now read from one index, `(app_name, route_pattern, method, duration, status_code)`. Before, SQLite had to read every row of the table to count errors.
- Child spans are indexed by `(parent_span_id, app_name, start_time)`, so they come back already sorted.
- Error filters (`status=5xx`, `errors=true`) use a partial index that only contains failed requests. It costs nothing for successful requests.
- Two indexes that no query used anymore were removed. Existing databases are migrated automatically on startup.

### Cheaper writes

- All SQL statements are prepared once at startup instead of on every call.
- `synchronous = NORMAL` in WAL mode. This is SQLite's recommended setting for WAL: the database cannot be corrupted, but a power loss can lose the last moments of data. For a local development tool that is the right trade.
- The store keeps an exact row counter instead of running `SELECT COUNT(*)` after every batch.
- Child spans of deleted spans are removed with one statement instead of one per span.
- Inserts use positional parameters, which are about 30 % cheaper per row in `better-sqlite3`.

### Less work per request in your app

- Trace and span IDs come from a 4 KB pool of secure random bytes instead of one system call per ID. In the Express benchmark this alone was 14 % of the adapter's CPU time.
- Header and query-string redaction no longer builds a new lookup table on every request.
- URLs without a query string skip the query redaction entirely.

### Less work for live updates

- Every live event is converted to JSON once and sent to all open dashboard tabs. Before, each tab did its own conversion.
- A dashboard tab that cannot keep up (more than 8 MiB waiting to be sent) is disconnected with code 1013. The dashboard reconnects automatically. Before, the collector's memory could grow without limit.
- Insights are cached until new spans, a route change or a clear arrive, and for at most 30 seconds.

## A data loss bug found along the way

While profiling we found that child spans were being lost.

**What happened:** an adapter buffers spans and sends them every 250 ms, or as soon as 50 are waiting. Child spans (database queries, `fetch` calls) finish before the request that started them. If a send happened between the two, the child spans went to the collector without their parent. The collector only kept child spans whose parent was in the same batch, so it silently discarded them.

**Who was affected:** any request that was in flight during one of those sends lost its child spans. With a 250 ms interval that is a large share of requests that take more than a few milliseconds. The effects were missing bars in the waterfall, missed N+1 findings and an incomplete dependency graph.

**The fix:**

- The adapter now holds child spans back until their parent request finishes, and then sends them together.
- Child spans that finish after their parent was already sent are forwarded on their own. The collector keeps them as long as it has seen the parent recently.
- Child spans whose parent never finishes are discarded after 2 minutes. They are counted in `droppedCount`, so the dashboard shows the loss instead of hiding it.

## What we tried and did not ship

- **Storing child spans as JSON inside the span row.** This made SQLite inserts about 29 % cheaper in a separate test. It would have required migrating existing databases and handling SQLite differently from ClickHouse. We decided the gain was too small for that risk.
- **A larger SQLite page cache.** It made no measurable difference at 50,000 spans.

## Reproduce

```bash
pnpm install
pnpm build
pnpm --filter @apiscope/collector bench
pnpm --filter @apiscope/express bench
```

Environment variables for the collector benchmark:

| Variable | Default | Meaning |
|---|---|---|
| `BENCH_PREFILL` | `50000` | Spans in the store before measuring (also the retention limit) |
| `BENCH_BATCHES` | `300` | Batches of 100 spans to send during the ingest measurement |
| `BENCH_API_ITERATIONS` | `20` | Requests per endpoint |
| `BENCH_PATHS` | all | Comma-separated list of endpoints to measure |
| `BENCH_STORAGE` | `file` | Set to `memory` for an in-memory SQLite database |
| `BENCH_PROFILE_DIR` | unset | Write a CPU profile of the collector process to this folder |
| `BENCH_CLICKHOUSE_URL` | unset | Use a ClickHouse server instead of SQLite, for example `http://127.0.0.1:8123` |
| `BENCH_CLICKHOUSE_DATABASE` | `apiscope_bench` | ClickHouse database to use |
| `BENCH_EXTERNAL_CPU_STAT` | unset | Path to the database container's cgroup `cpu.stat`, to also report database CPU |

For the Express benchmark, `BENCH_REQUESTS` sets the number of requests (default 20,000).

To fill ClickHouse with large synthetic data (default 100 million spans and 300 million child spans):

```bash
docker run -d --name apiscope-clickhouse --network host clickhouse/clickhouse-server:24.8
pnpm --filter @apiscope/store-clickhouse build
BENCH_SPANS=100000000 node packages/store-clickhouse/bench/scale-fill.mjs
BENCH_CLICKHOUSE_URL=http://127.0.0.1:8123 BENCH_CLICKHOUSE_DATABASE=apiscope_scale BENCH_PREFILL=0 \
  pnpm --filter @apiscope/collector bench
```

To run the ClickHouse store tests against a server you already run, set `APISCOPE_CLICKHOUSE_URL` (plus `APISCOPE_CLICKHOUSE_USER` and `APISCOPE_CLICKHOUSE_PASSWORD` if needed). Without it the tests start ClickHouse with Testcontainers.
