# apiscope

[![npm](https://img.shields.io/npm/v/apiscope.svg)](https://www.npmjs.com/package/apiscope) [![license](https://img.shields.io/npm/l/apiscope.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

See every request your JavaScript API handles, find out why it is slow or failing, and keep it fast with load tests and CI budgets. apiscope runs on your machine, needs no account and sends no data anywhere.

Works with Next.js (App and Pages Router), Express, Fastify, NestJS and Hono.

![The apiscope dashboard: one line per route with every request as a stroke, and the problems found in your traffic](https://raw.githubusercontent.com/marcelbaklouti/apiscope/main/docs/screenshots/insights.png)

This package is the command-line tool. It starts the local collector and dashboard, runs load tests and CI checks, generates load scenarios from real traffic and serves an MCP server for coding agents. Your app also needs the adapter for its framework.

## Get started

**1. Start apiscope** in your project folder and leave it running:

```bash
npx apiscope dev
```

The dashboard opens at http://127.0.0.1:4620. apiscope detects your framework and package manager and prints the exact install command and code to add.

**2. Add the adapter** for your framework as a regular dependency:

| Framework | Package | Setup |
| --- | --- | --- |
| Next.js | [`@apiscope/next`](https://www.npmjs.com/package/@apiscope/next) | `instrumentation.ts` with `withApiscope()` |
| Express | [`@apiscope/express`](https://www.npmjs.com/package/@apiscope/express) | `app.use(apiscopeExpress())` |
| Fastify | [`@apiscope/fastify`](https://www.npmjs.com/package/@apiscope/fastify) | `app.register(apiscopeFastify)` |
| NestJS | [`@apiscope/nestjs`](https://www.npmjs.com/package/@apiscope/nestjs) | `ApiscopeModule.forRoot()` |
| Hono | [`@apiscope/hono`](https://www.npmjs.com/package/@apiscope/hono) | `apiscopeHono(app)` |

**3. Use your app.** Every request shows up in the dashboard right away.

## Commands

| Command | What it does |
| --- | --- |
| `apiscope dev` | Start the collector and dashboard on `127.0.0.1:4620` with SQLite storage in `.apiscope/`. `--no-open` keeps the browser closed. |
| `apiscope ci` | Start the collector and your app, run the load scenarios from `apiscope.config.ts` and check their budgets. Exit code 0 passes, 1 fails a budget, baseline or route check, 2 is a runtime error. |
| `apiscope generate-scenario --base-url <url>` | Turn the traffic you just captured, or a HAR file (`--from-har`), into a load scenario in `apiscope.config.ts`. |
| `apiscope mcp` | Start an MCP server so coding agents can search requests, read insights and run bounded load tests. `--http` serves streamable HTTP instead of stdio. |
| `apiscope serve` | Start the collector as a shared backend for staging or production (ClickHouse, auth, sampling). |

All commands take `--config <path>`; by default `apiscope.config.ts` in the current folder is used. `apiscope --help` lists every flag.

## The dashboard

A live latency scope runs across the top of every page: one mark per request, a ring for a client error, a diamond for a server error. Below it are five areas, each on a number key:

| Key | Area | What you do there |
| --- | --- | --- |
| `1` | Now | Read what is wrong right now, ranked, with a fix for each problem |
| `2` | Requests | Inspect single requests with their queries and outbound calls, filter, replay, export HAR |
| `3` | Routes | Compare routes by latency, errors and N+1 counts |
| `4` | Load | Start a load test and read its results against budgets |
| `5` | System | See what each route calls and where the CPU time goes |

![One request with an N+1 query: 12 identical SELECT statements drawn as a waterfall](https://raw.githubusercontent.com/marcelbaklouti/apiscope/main/docs/screenshots/inspector-n-plus-one.png)

## Load tests and CI budgets

Write scenarios and budgets in `apiscope.config.ts` and commit it. The dashboard's load view and `apiscope ci` read the same file.

```ts
import { defineConfig } from 'apiscope'

export default defineConfig({
  ci: {
    webServer: { command: 'npm run start' },
    readiness: { url: 'http://localhost:3000/health' },
    scenarios: [
      {
        scenario: {
          name: 'checkout',
          baseUrl: 'http://localhost:3000',
          targets: [
            { label: 'list', method: 'GET', path: '/api/products', weight: 3 },
            {
              label: 'checkout',
              method: 'POST',
              path: '/api/checkout',
              headers: { 'content-type': 'application/json' },
              body: '{"items":[1]}',
              expectStatus: [201]
            }
          ],
          model: { kind: 'open', phases: [{ durationMs: 30000, rps: 100 }] },
          warmupMs: 2000
        },
        assertions: { p95MaxMs: 120, errorRateMax: 0.01 }
      }
    ]
  }
})
```

```bash
apiscope ci                         # run every scenario and check budgets
apiscope ci --update-baseline       # save the current numbers as the baseline
apiscope ci --junit report.xml --markdown summary.md
```

The load generator runs outside your app process and measures latency from the moment each request should have been sent, so slow responses can't hide behind each other. A response counts as an error when the connection fails or its status is not expected; without `expectStatus`, any `2xx` or `3xx` is expected. On GitHub Actions the Markdown summary is added to the job summary.

## Safe by default

- Binds to `127.0.0.1`. Requests from other websites are refused, so a page you visit can't read your data or start a load test.
- Secrets in headers and query strings are redacted before anything is stored. Bodies are capped at 64 KB.
- Load tests only target localhost unless you list other hosts in `collector.load.allowRemoteHosts`.

## Configuration

| Setting | Default | What it does |
| --- | --- | --- |
| `collector.port` | `4620` | Port of the collector and dashboard |
| `collector.allowedHosts` | none | Extra host names allowed to reach the collector, for example behind a dev proxy |
| `collector.load.allowRemoteHosts` | none | Hosts other than localhost that load tests may target |
| `ci.webServer` | none | Command that starts your app during `apiscope ci` |
| `ci.failOnInsights` | off | Fail CI on `critical` or `warning` insights |

Config errors name the exact path, for example `ci.scenarios[0].assertions.p95MaxMs`.

## Requirements

Node.js 24 or later.

## More

- [Full documentation and diagrams](https://github.com/marcelbaklouti/apiscope#readme)
- [Self-hosting for production](https://github.com/marcelbaklouti/apiscope#self-hosting-for-production)
- [Release notes](https://github.com/marcelbaklouti/apiscope/tree/main/docs/releases)

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
