import { fork } from 'node:child_process'

const requestCount = Number(process.env.BENCH_REQUESTS ?? 20000)
const concurrency = 16

function startProcess(scriptUrl, env) {
  const child = fork(scriptUrl, { env: { ...process.env, ...env }, execArgv: env.BENCH_WITH_ADAPTER === 'true' && process.env.BENCH_PROFILE_DIR !== undefined ? ['--cpu-prof', `--cpu-prof-dir=${process.env.BENCH_PROFILE_DIR}`] : [] })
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

async function drive(port) {
  let issued = 0
  const worker = async () => {
    while (issued < requestCount) {
      issued += 1
      const response = await fetch(`http://127.0.0.1:${port}/api/users/${issued}?page=2`)
      await response.arrayBuffer()
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
}

async function measure(withAdapter, collectorUrl) {
  const server = startProcess(new URL('./express-server.mjs', import.meta.url), {
    BENCH_WITH_ADAPTER: String(withAdapter),
    BENCH_COLLECTOR_URL: collectorUrl
  })
  const { port } = await server.ready
  await drive(port)
  const cpuBefore = await server.cpuMicros()
  const started = performance.now()
  await drive(port)
  const seconds = (performance.now() - started) / 1000
  const cpuMicros = (await server.cpuMicros()) - cpuBefore
  await server.close()
  return { requestsPerSecond: requestCount / seconds, cpuMicrosPerRequest: cpuMicros / requestCount }
}

const collector = startProcess(new URL('../../collector/bench/collector-process.mjs', import.meta.url), { BENCH_PREFILL: '50000' })
const { port: collectorPort } = await collector.ready
const collectorUrl = `ws://127.0.0.1:${collectorPort}/ws/ingest`
const without = await measure(false, collectorUrl)
const collectorCpuMiddle = await collector.cpuMicros()
const withAdapter = await measure(true, collectorUrl)
const collectorCpuAfter = await collector.cpuMicros()
await collector.close()
console.log(`express without adapter: ${Math.round(without.requestsPerSecond)} req/s, ${without.cpuMicrosPerRequest.toFixed(1)} µs app CPU per request`)
console.log(`express with adapter:    ${Math.round(withAdapter.requestsPerSecond)} req/s, ${withAdapter.cpuMicrosPerRequest.toFixed(1)} µs app CPU per request`)
console.log(`adapter overhead: ${(withAdapter.cpuMicrosPerRequest - without.cpuMicrosPerRequest).toFixed(1)} µs app CPU per request`)
console.log(`collector CPU per ingested request: ${((collectorCpuAfter - collectorCpuMiddle) / (requestCount * 2)).toFixed(1)} µs`)
