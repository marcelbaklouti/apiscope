import { createCollector } from '../dist/index.js'

async function createBenchStore() {
  const clickhouseUrl = process.env.BENCH_CLICKHOUSE_URL
  if (clickhouseUrl === undefined) return undefined
  const { ClickHouseSpanStore } = await import('../../store-clickhouse/dist/index.js')
  const store = new ClickHouseSpanStore({
    url: clickhouseUrl,
    database: process.env.BENCH_CLICKHOUSE_DATABASE ?? 'apiscope_bench',
    retentionDays: null
  })
  await store.init()
  return store
}

const store = await createBenchStore()
const collector = createCollector({
  dbPath: process.env.BENCH_DB_PATH ?? ':memory:',
  port: 0,
  retentionRows: Number(process.env.BENCH_PREFILL ?? 50000),
  ...(store === undefined ? {} : { store })
})
const address = await collector.listen()
process.send({ type: 'listening', port: address.port })
process.on('message', async (message) => {
  if (message.type === 'cpu') process.send({ type: 'cpu', usage: process.cpuUsage() })
  if (message.type === 'close') {
    await collector.close()
    process.exit(0)
  }
})
