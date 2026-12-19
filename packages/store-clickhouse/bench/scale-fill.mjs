import { createClient } from '@clickhouse/client'
import { ClickHouseSpanStore } from '../dist/index.js'

const url = process.env.BENCH_CLICKHOUSE_URL ?? 'http://127.0.0.1:8123'
const database = process.env.BENCH_CLICKHOUSE_DATABASE ?? 'apiscope_scale'
const totalSpans = Number(process.env.BENCH_SPANS ?? 100_000_000)
const childSpansPerSpan = 3
const chunkSpans = 5_000_000
const spreadMs = 7 * 24 * 60 * 60 * 1000
const routeCount = 20
const appCount = 3

const store = new ClickHouseSpanStore({ url, database, retentionDays: null })
await store.init()
await store.close()
const client = createClient({ url, request_timeout: 3_600_000, clickhouse_settings: { max_insert_threads: 4 } })

const startOfWindowMs = Date.now() - spreadMs
const spanIdOf = (numberExpression) => `leftPad(lower(hex(sipHash64(${numberExpression}, 'span'))), 16, '0')`

for (let appIndex = 0; appIndex < appCount; appIndex++) {
  await client.insert({
    table: `${database}.routes`,
    format: 'JSONEachRow',
    values: Array.from({ length: routeCount }, (unused, routeIndex) => ({
      app_name: `app-${appIndex}`,
      method: routeIndex % 4 === 0 ? 'POST' : 'GET',
      pattern: `/api/resource-${routeIndex}/:id`,
      source_file: null
    }))
  })
}

const started = performance.now()
for (let offset = 0; offset < totalSpans; offset += chunkSpans) {
  const size = Math.min(chunkSpans, totalSpans - offset)
  await client.command({
    query: `INSERT INTO ${database}.spans
      (id, trace_id, parent_span_id, load_run_id, method, route_pattern, actual_path, status_code, start_time, ttfb, duration, framework, runtime, error_json, request_json, response_json, app_name)
      SELECT
        ${spanIdOf('number')},
        leftPad(lower(hex(sipHash64(number, 'trace'))), 16, '0') || leftPad(lower(hex(sipHash64(number, 'trace-low'))), 16, '0'),
        NULL,
        NULL,
        if(number % ${routeCount} % 4 = 0, 'POST', 'GET'),
        concat('/api/resource-', toString(number % ${routeCount}), '/:id'),
        concat('/api/resource-', toString(number % ${routeCount}), '/', toString(number), if(number % 9 = 0, '?page=2', '')),
        multiIf(number % 37 = 0, 500, number % 11 = 0, 404, 200),
        ${startOfWindowMs} + number * ${spreadMs / totalSpans},
        2 + number % 7,
        5 + number % 113 + if(number % 997 = 0, 1500, 0),
        'express',
        'node',
        if(number % 37 = 0, '{"message":"database timeout","name":"Error"}', NULL),
        concat('{"headers":{"accept":"application/json","user-agent":"bench/', toString(number % 50), '","authorization":"[redacted]"},"truncated":false,"redactedHeaders":["authorization"]}'),
        if(number % ${routeCount} = 3, '{"headers":{"content-type":"application/json","content-length":"48000"},"truncated":false,"redactedHeaders":[]}', '{"headers":{"content-type":"application/json","content-length":"512","cache-control":"no-store"},"truncated":false,"redactedHeaders":[]}'),
        concat('app-', toString(number % ${appCount}))
      FROM numbers(${offset}, ${size})`
  })
  await client.command({
    query: `INSERT INTO ${database}.child_spans
      (id, parent_span_id, trace_id, kind, url, method, status_code, start_time, ttfb, duration, error_json, db_system, db_statement, db_operation, db_target, db_row_count)
      SELECT
        leftPad(lower(hex(sipHash64(number, 'child'))), 16, '0'),
        ${spanIdOf(`intDiv(number, ${childSpansPerSpan})`)},
        leftPad(lower(hex(sipHash64(intDiv(number, ${childSpansPerSpan}), 'trace'))), 16, '0') || leftPad(lower(hex(sipHash64(intDiv(number, ${childSpansPerSpan}), 'trace-low'))), 16, '0'),
        if(number % ${childSpansPerSpan} = 2, 'fetch', 'db'),
        if(number % ${childSpansPerSpan} = 2, 'http://payments.internal/charge', NULL),
        if(number % ${childSpansPerSpan} = 2, 'POST', NULL),
        if(number % ${childSpansPerSpan} = 2, 200, NULL),
        ${startOfWindowMs} + intDiv(number, ${childSpansPerSpan}) * ${spreadMs / totalSpans} + number % ${childSpansPerSpan},
        NULL,
        1 + number % 4,
        NULL,
        if(number % ${childSpansPerSpan} = 2, NULL, 'postgresql'),
        if(number % ${childSpansPerSpan} = 2, NULL, if(intDiv(number, ${childSpansPerSpan}) % 5 = 0, 'SELECT * FROM items WHERE owner_id = $1', 'SELECT * FROM users WHERE id = $1')),
        if(number % ${childSpansPerSpan} = 2, NULL, 'SELECT'),
        if(number % ${childSpansPerSpan} = 2, NULL, 'appdb'),
        if(number % ${childSpansPerSpan} = 2, NULL, 1)
      FROM numbers(${offset * childSpansPerSpan}, ${size * childSpansPerSpan})`
  })
  const done = offset + size
  const seconds = (performance.now() - started) / 1000
  console.log(`${done.toLocaleString('en-US')} spans and ${(done * childSpansPerSpan).toLocaleString('en-US')} child spans after ${seconds.toFixed(0)} s`)
}
const sizes = await (
  await client.query({
    query: `SELECT table, sum(rows) AS rows, formatReadableSize(sum(data_compressed_bytes)) AS compressed, formatReadableSize(sum(data_uncompressed_bytes)) AS uncompressed
      FROM system.parts WHERE database = {database:String} AND active GROUP BY table ORDER BY table`,
    query_params: { database },
    format: 'JSONEachRow'
  })
).json()
console.table(sizes)
await client.close()
