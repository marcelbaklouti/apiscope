# @apiscope/load

[![npm](https://img.shields.io/npm/v/@apiscope/load.svg)](https://www.npmjs.com/package/@apiscope/load) [![license](https://img.shields.io/npm/l/@apiscope/load.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

The apiscope load generator: sends real HTTP requests from worker threads and measures latency without coordinated omission.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** Usually not. Run load tests from the dashboard's Load area or with `apiscope ci` from the [`apiscope`](https://www.npmjs.com/package/apiscope) CLI. Use the package directly to run scenarios from your own scripts.

## Why the numbers are honest

- **Out of process.** Requests are sent from worker threads over real HTTP, never from inside the app under test, so the load generator does not slow the app down.
- **No coordinated omission.** In the open model (fixed requests per second), latency is measured from the moment a request *should* have been sent. A slow response can't hide the requests queued behind it.
- **Errors are errors.** A response counts as an error when the connection fails or its status is not expected. Without `expectStatus`, any `2xx` or `3xx` is expected, so a `401` or `500` fails a budget instead of looking fast.
- **No hidden overload.** At most 1,024 requests per worker wait for an answer. Requests that could not be sent are counted in `droppedRequests`, and any budget fails when there are more than `droppedRequestsMax`, which is 0 by default.
- **Localhost only** unless you list other hosts in `allowRemoteHosts`.

## Run a scenario

```ts
import { evaluateAssertions, runLoadTest } from '@apiscope/load'

const result = await runLoadTest({
  name: 'checkout',
  baseUrl: 'http://localhost:3000',
  targets: [
    { label: 'list', method: 'GET', path: '/api/products', weight: 3 },
    { label: 'checkout', method: 'POST', path: '/api/checkout', body: '{"items":[1]}', expectStatus: [201] }
  ],
  model: { kind: 'open', phases: [{ durationMs: 30000, rps: 100 }] },
  warmupMs: 2000
})

console.log(result.latency, result.errorRate, result.perTarget)
```

Two models are available: `open` (fixed requests per second, in phases you can ramp) and `closed` (a fixed number of concurrent virtual users). `evaluateAssertions` checks a result against budgets such as `p95MaxMs` or `errorRateMax`, overall and per target.

## Also included

- `generateScenario` builds a scenario and suggested budgets from captured traffic.
- `spansFromHar` and `spansToHar` convert between HAR files and apiscope requests.

## Compatibility

Node.js 24 or later.

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
