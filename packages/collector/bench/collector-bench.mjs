import { encodeWireMessage, PROTOCOL_VERSION } from '@apiscope/core'
import { fork } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const routeCount = 20
const prefillSpanCount = Number(process.env.BENCH_PREFILL ?? 50000)
const batchSize = 100
const ingestBatchCount = Number(process.env.BENCH_BATCHES ?? 300)
const apiIterations = Number(process.env.BENCH_API_ITERATIONS ?? 20)

let spanSequence = 0

function buildSpan(startTime) {
  spanSequence += 1
  const routeIndex = spanSequence % routeCount
  const spanId = `span-${spanSequence}`
  const traceId = `trace-${spanSequence}`
  const span = {
    id: spanId,
    traceId,
    method: routeIndex % 4 === 0 ? 'POST' : 'GET',
    routePattern: `/api/resource-${routeIndex}/:id`,
    actualPath: `/api/resource-${routeIndex}/${spanSequence}`,
    statusCode: spanSequence % 37 === 0 ? 500 : spanSequence % 11 === 0 ? 404 : 200,
    timing: { start: startTime, ttfb: 2 + (spanSequence % 7), duration: 5 + (spanSequence % 113) },
    framework: 'express',
    runtime: 'node',
    request: { headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'bench' }, truncated: false, redactedHeaders: ['authorization'] },
    response: { headers: { 'content-type': 'application/json', 'content-length': '512' }, truncated: false, redactedHeaders: [] }
  }
  const childSpans = []
  const queryCount = routeIndex % 5 === 0 ? 8 : 2
  for (let queryIndex = 0; queryIndex < queryCount; queryIndex++) {
    childSpans.push({
      kind: 'db',
      id: `${spanId}-db-${queryIndex}`,
      parentSpanId: spanId,
      traceId,
      system: 'postgresql',
      statement: routeIndex % 5 === 0 ? 'SELECT * FROM items WHERE owner_id = $1' : `SELECT * FROM table_${queryIndex} WHERE id = $1`,
      operation: 'SELECT',
      target: routeIndex % 5 === 0 ? 'items' : `table_${queryIndex}`,
      rowCount: 1,
      timing: { start: startTime + queryIndex, ttfb: 0.5, duration: 1 }
    })
  }
  childSpans.push({
    kind: 'fetch',
    id: `${spanId}-fetch`,
    parentSpanId: spanId,
    traceId,
    url: `http://payments.internal/charge/${routeIndex}`,
    method: 'POST',
    statusCode: 200,
    timing: { start: startTime + 3, ttfb: 1, duration: 4 }
  })
  return { span, childSpans }
}

function buildBatch() {
  const spans = []
  const childSpans = []
  const now = Date.now()
  for (let index = 0; index < batchSize; index++) {
    const built = buildSpan(now + index)
    spans.push(built.span)
    childSpans.push(...built.childSpans)
  }
  return encodeWireMessage({ type: 'span-batch', protocolVersion: PROTOCOL_VERSION, spans, childSpans, droppedCount: 0 })
}

async function postBatch(baseUrl, body) {
  const response = await fetch(`${baseUrl}/ingest`, { method: 'POST', headers: { 'x-apiscope-app': 'bench' }, body })
  if (response.status !== 202) throw new Error(`ingest failed with ${response.status}: ${(await response.text()).slice(0, 500)}`)
}

function percentile(sortedValues, quantile) {
  const index = Math.min(sortedValues.length - 1, Math.ceil(quantile * sortedValues.length) - 1)
  return sortedValues[Math.max(0, index)]
}

function formatMs(value) {
  return `${value.toFixed(2)} ms`
}

function readExternalCpuMicros() {
  const cpuStatPath = process.env.BENCH_EXTERNAL_CPU_STAT
  if (cpuStatPath === undefined) return null
  const usageLine = readFileSync(cpuStatPath, 'utf8').split('\n').find((line) => line.startsWith('usage_usec '))
  return usageLine === undefined ? null : Number(usageLine.split(' ')[1])
}

function startCollectorProcess(dbPath) {
  const child = fork(new URL('./collector-process.mjs', import.meta.url), {
    env: { ...process.env, BENCH_DB_PATH: dbPath, BENCH_PREFILL: String(prefillSpanCount) },
    execArgv: process.env.BENCH_PROFILE_DIR === undefined ? [] : ['--cpu-prof', `--cpu-prof-dir=${process.env.BENCH_PROFILE_DIR}`]
  })
  const pending = []
  child.on('message', (message) => pending.shift()?.(message))
  const nextMessage = () => new Promise((resolve) => pending.push(resolve))
  return {
    ready: nextMessage(),
    async cpuMicros() {
      const reply = nextMessage()
      child.send({ type: 'cpu' })
      const { usage } = await reply
      return usage.user + usage.system
    },
    async close() {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.send({ type: 'close' })
      await exited
    }
  }
}

async function measureEndpoint(baseUrl, path, collectorProcess) {
  const durations = []
  const cpuBefore = await collectorProcess.cpuMicros()
  const externalCpuBefore = readExternalCpuMicros()
  for (let iteration = 0; iteration < apiIterations; iteration++) {
    const started = performance.now()
    const response = await fetch(`${baseUrl}${path}`)
    await response.arrayBuffer()
    if (response.status !== 200) throw new Error(`${path} answered ${response.status}`)
    durations.push(performance.now() - started)
  }
  const cpuMicros = (await collectorProcess.cpuMicros()) - cpuBefore
  const externalCpuAfter = readExternalCpuMicros()
  durations.sort((left, right) => left - right)
  return {
    path,
    p50: percentile(durations, 0.5),
    p95: percentile(durations, 0.95),
    cpuPerRequestMs: cpuMicros / 1000 / apiIterations,
    externalCpuPerRequestMs: externalCpuBefore === null || externalCpuAfter === null ? null : (externalCpuAfter - externalCpuBefore) / 1000 / apiIterations
  }
}

async function main() {
  const useClickHouse = process.env.BENCH_CLICKHOUSE_URL !== undefined
  const useFile = !useClickHouse && process.env.BENCH_STORAGE !== 'memory'
  const directory = mkdtempSync(join(tmpdir(), 'apiscope-bench-'))
  const collectorProcess = startCollectorProcess(useFile ? join(directory, 'spans.db') : ':memory:')
  const { port } = await collectorProcess.ready
  const baseUrl = `http://127.0.0.1:${port}`
  await fetch(`${baseUrl}/ingest`, {
    method: 'POST',
    body: encodeWireMessage({
      type: 'handshake',
      protocolVersion: PROTOCOL_VERSION,
      app: { name: 'bench', framework: 'express', runtime: 'node' },
      routes: Array.from({ length: routeCount }, (unused, routeIndex) => ({
        method: routeIndex % 4 === 0 ? 'POST' : 'GET',
        pattern: `/api/resource-${routeIndex}/:id`
      }))
    })
  })
  const prefillStarted = performance.now()
  for (let prefilled = 0; prefilled < prefillSpanCount; prefilled += batchSize) await postBatch(baseUrl, buildBatch())
  const prefillSeconds = (performance.now() - prefillStarted) / 1000

  const bodies = Array.from({ length: ingestBatchCount }, () => buildBatch())
  const ingestCpuBefore = await collectorProcess.cpuMicros()
  const ingestExternalCpuBefore = readExternalCpuMicros()
  const ingestStarted = performance.now()
  for (const body of bodies) await postBatch(baseUrl, body)
  const ingestSeconds = (performance.now() - ingestStarted) / 1000
  const ingestCpuMicros = (await collectorProcess.cpuMicros()) - ingestCpuBefore
  const ingestExternalCpuAfter = readExternalCpuMicros()
  const ingestedSpans = ingestBatchCount * batchSize

  const endpointResults = []
  const defaultPaths = [
    '/api/routes',
    '/api/dependencies',
    '/api/insights',
    '/api/route-stats',
    '/api/spans?limit=200',
    '/api/spans?limit=1000&status=5xx',
    '/api/spans.har?limit=1000'
  ]
  const paths = process.env.BENCH_PATHS === undefined ? defaultPaths : process.env.BENCH_PATHS.split(',')
  for (const path of paths) {
    endpointResults.push(await measureEndpoint(baseUrl, path, collectorProcess))
  }
  await collectorProcess.close()
  const databaseBytes = ['spans.db', 'spans.db-wal']
    .map((name) => join(directory, name))
    .filter((path) => existsSync(path))
    .reduce((total, path) => total + statSync(path).size, 0)
  rmSync(directory, { recursive: true, force: true })

  const storageLabel = useClickHouse ? 'ClickHouse' : useFile ? 'SQLite file (WAL)' : 'SQLite in memory'
  console.log(`storage: ${storageLabel}, ${prefillSpanCount} spans prefilled, batches of ${batchSize} spans with child spans`)
  console.log('cpu = collector process CPU time only')
  if (useFile) console.log(`database size on disk: ${(databaseBytes / 1024 / 1024).toFixed(0)} MiB`)
  if (prefillSpanCount > 0) console.log(`prefill: ${Math.round(prefillSpanCount / prefillSeconds)} spans/s`)
  console.log(
    `ingest: ${Math.round(ingestedSpans / ingestSeconds)} spans/s, ${(ingestCpuMicros / ingestedSpans).toFixed(1)} µs CPU per span${ingestExternalCpuBefore === null || ingestExternalCpuAfter === null ? '' : `, database ${((ingestExternalCpuAfter - ingestExternalCpuBefore) / ingestedSpans).toFixed(1)} µs CPU per span (inserts only, background merges excluded)`}`
  )
  for (const result of endpointResults) {
    console.log(`${result.path.padEnd(36)} p50 ${formatMs(result.p50).padStart(11)}  p95 ${formatMs(result.p95).padStart(11)}  cpu ${formatMs(result.cpuPerRequestMs).padStart(11)}${result.externalCpuPerRequestMs === null ? '' : `  database cpu ${formatMs(result.externalCpuPerRequestMs).padStart(11)}`}`)
  }
}

await main()
