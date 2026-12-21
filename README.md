# apiscope

See every request your JavaScript API handles, find out why it is slow or failing, and keep it fast with load tests and CI budgets. apiscope runs on your machine, needs no account and sends no data anywhere.

Works with Next.js (App and Pages Router), Express, Fastify, NestJS and Hono.

[![npm](https://img.shields.io/npm/v/apiscope.svg)](https://www.npmjs.com/package/apiscope)
[![license](https://img.shields.io/npm/l/apiscope.svg)](LICENSE)

![The Now area: one line per route, each stroke a request, failures pointing down in red, then the problems found in your traffic with a fix for each](docs/screenshots/insights.png)

## Why use it

When an endpoint is slow, you usually have to guess: is it the database, an outbound call, the payload size, or the code itself? apiscope answers that question while you develop.

- **See each request in detail.** Headers, body, status, timing, and every database query and outbound `fetch` it made, drawn as blue bars above the request's line.
- **Get told what to fix.** apiscope reads your traffic and lists concrete problems: N+1 queries, uncompressed responses, missing cache headers, slow routes, error hotspots. Each comes with a code snippet for your framework.
- **Measure under load, correctly.** The load generator runs outside your app process and measures latency from the moment a request *should* have been sent, so slow responses can't hide behind each other.
- **Stop regressions in CI.** Write latency and error budgets in a config file. `apiscope ci` fails the build when a change breaks them.

## How it fits together

```mermaid
flowchart LR
    appnode["Your app<br/>+ apiscope adapter"]
    subgraph local["npx apiscope dev, on 127.0.0.1:4620"]
        collector["Collector"] --> db[("SQLite file<br/>in .apiscope/")]
        db --> dashboard["Dashboard"]
        load["Load generator"]
    end
    browser["Your browser"]
    appnode -- "request data" --> collector
    load -. "real HTTP requests" .-> appnode
    dashboard --> browser
```

There are two parts:

1. **The adapter** is a small package you add to your app. It records each request (and the database queries and outbound calls inside it) and streams that data to the collector. If the collector is not running, the adapter does nothing and your app is not affected.
2. **The collector** (`npx apiscope dev`) stores the data in a local SQLite file and serves the dashboard. It also runs load tests and CI checks.

Both bind to `127.0.0.1`. Nothing leaves your machine.

## Get started

### 1. Start apiscope

```bash
npx apiscope dev
```

This starts the collector and opens the dashboard at **http://127.0.0.1:4620**. Run it from your project folder: it detects your framework and package manager and prints the exact install command and code to add. Leave it running.

### 2. Add the adapter to your app

Install the adapter for your framework as a regular dependency (not `-D`, because your app imports it). It switches itself off when `NODE_ENV=production`, so it is safe to leave in.

<details open>
<summary><b>Next.js</b> (App or Pages Router)</summary>

```bash
npm install @apiscope/next
```

```ts
// instrumentation.ts
import { withApiscope } from '@apiscope/next'

const apiscope = withApiscope({ appName: 'web' })
export const register = apiscope.register
export const onRequestError = apiscope.onRequestError
```
</details>

<details>
<summary><b>Express</b></summary>

```bash
npm install @apiscope/express
```

```ts
import { apiscopeErrorHandler, apiscopeExpress } from '@apiscope/express'

app.use(apiscopeExpress({ appName: 'api' }))
// ... your routes ...
app.use(apiscopeErrorHandler())
```

`apiscopeErrorHandler()` goes after your routes so thrown errors are recorded with their stack trace. It passes the error on to your own error handler.
</details>

<details>
<summary><b>Fastify</b></summary>

```bash
npm install @apiscope/fastify
```

```ts
import { apiscopeFastify } from '@apiscope/fastify'

await app.register(apiscopeFastify, { appName: 'api' })
```
</details>

<details>
<summary><b>NestJS</b></summary>

```bash
npm install @apiscope/nestjs
```

```ts
import { ApiscopeModule } from '@apiscope/nestjs'

@Module({ imports: [ApiscopeModule.forRoot({ appName: 'api' })] })
export class AppModule {}
```
</details>

<details>
<summary><b>Hono</b> (Node, Bun, Deno, Cloudflare Workers, Edge)</summary>

```bash
npm install @apiscope/hono
```

```ts
import { apiscopeHono } from '@apiscope/hono'

apiscopeHono(app, { appName: 'edge-api' })
```
</details>

### 3. Use your app

Start your app as usual and send it a few requests. They show up in the dashboard immediately.

## What a request looks like

```mermaid
sequenceDiagram
    participant Client
    participant App as Your app + adapter
    participant Collector
    participant Dashboard

    Client->>App: GET /api/users/8/orders
    App->>App: 12 SQL queries, 1 fetch
    App-->>Client: 200 OK (15 ms)
    App->>App: redact secrets, cap bodies at 64 KB
    App--)Collector: request + 13 child spans (batched)
    Collector->>Collector: store in SQLite
    Collector--)Dashboard: live update
```

The adapter sends data in the background after the response has gone out, so the client never waits for apiscope.

## The dashboard

The top of the dashboard draws your API live. Every route has its own line, and every request is one stroke on it:

- **Up** means the request was answered. The taller the stroke, the longer it took.
- **Down** means it failed with a server error.

So a route that fails, slows down or goes quiet is visible without reading a number. Click a stroke to open that request.

Every state has one colour and one shape, the same on every page:

| Mark | Meaning |
|---|---|
| Green dot | Answered normally |
| Yellow triangle | Slow |
| Yellow ring | Client error (4xx) |
| Red diamond | Server error (5xx) |
| Blue, solid | Database call |
| Violet, hatched | HTTP call to another service |

Five areas sit on the number keys:

| Key | Area | What you do there |
|---|---|---|
| `1` | **Now** | Read what is wrong right now, ranked, with a fix for each problem |
| `2` | **Requests** | Inspect single requests, filter, replay, export |
| `3` | **Routes** | Compare routes by latency, errors and N+1 counts |
| `4` | **Load tests** | Start a load test and read its results |
| `5` | **System** | See what each route calls and where the CPU time goes |

`⌘K` (or `Ctrl K`) jumps anywhere. `j` and `k` move through lists.

### Requests: one request, everything inside it

Click a request to see it as a single line from start to finish: database calls stand above it, calls to other services hang below it, and gaps are your own code. A row of equal blue bars is an N+1 query. Under the line, each call is listed with its duration. Use **replay** to send the same request again, or copy it as cURL (for bash, zsh or PowerShell) or `fetch`. Redacted headers such as `authorization` and `cookie` are left out of copies.

![A request with an N+1 query: 12 identical SELECT statements inside one request, drawn as blue bars above the request's line](docs/screenshots/inspector-n-plus-one.png)

Filter by method, route, status (`5xx`, `404`), path text, minimum duration, or by state (server errors, client errors, slow). Filters search everything stored, not only what is on screen. **Pause** freezes the list while you read, **export HAR** downloads the filtered requests, **delete all** removes everything stored.

### Errors with their stack trace

Failed requests show the error name, message and stack. Each frame in your own code links straight to the file and line in VS Code, Cursor or WebStorm.

![A 500 response with its TypeError and stack trace, frames linking to the editor](docs/screenshots/inspector-error.png)

### Routes

Every route your app defines, found from the framework itself, with its request count, failures, typical and slowest durations, its last 40 requests, and how many requests repeat a query. Routes that fail or are slow come first.

![Routes table with latency percentiles per route](docs/screenshots/routes.png)

### Load tests

Describe a run as a sentence (method, path, rate, duration, warm-up, which statuses count as success, the p95 budget) and copy the matching config. Each finished run shows latency percentiles against its budgets, the status codes that came back, and results per target.

![Result of a load run: percentiles against budgets, kept or broken, per-target table](docs/screenshots/load-run.png)

### System

**What each route calls** draws which routes talk to which databases and services, and how often. **Where the CPU goes** samples your app's CPU on demand and shows a flamegraph you can download as pprof.

![Dependency graph: routes on the left, the databases and services they call on the right](docs/screenshots/system.png)

**Settings** (top right) holds the theme, whether new requests light up, your editor for stack links, and the resolved config.

## Load testing and CI

Write your load scenarios and budgets in `apiscope.config.ts` and commit it. The same file drives the dashboard's load view and `apiscope ci`.

```ts
// apiscope.config.ts
import { defineConfig } from 'apiscope'

export default defineConfig({
  ci: {
    webServer: { command: 'npm run start' },
    readiness: { url: 'http://localhost:3000/health' },
    baselinePath: 'apiscope-baseline.json',
    tolerances: { p95Pct: 10 },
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
        assertions: {
          p95MaxMs: 120,
          errorRateMax: 0.01,
          targets: { checkout: { p99MaxMs: 300 } }
        }
      }
    ]
  }
})
```

A response counts as an error when it is a connection failure or its status is not expected. Without `expectStatus`, any `2xx` or `3xx` is expected, so a `401` or `500` fails the budget instead of looking fast.

```mermaid
flowchart TD
    start["apiscope ci"] --> collector["Start the collector"]
    collector --> server["Start your app (ci.webServer)<br/>with the adapter pointed at the collector"]
    server --> ready["Wait until the readiness URL answers"]
    ready --> run["Run each scenario"]
    run --> check{"Budgets, baseline<br/>and route changes OK?"}
    check -- yes --> pass["exit 0"]
    check -- no --> fail["exit 1"]
    run -. "app crashed, bad config" .-> error["exit 2"]
```

```bash
apiscope ci                               # run scenarios and check budgets
apiscope ci --scenario checkout           # run one scenario
apiscope ci --update-baseline             # save the current numbers as the new baseline
apiscope ci --json report.json --junit report.xml --markdown summary.md
```

On GitHub Actions the Markdown summary is also added to the job summary automatically.

Don't want to write scenarios by hand? Generate one from traffic you already captured, or from a HAR file recorded in your browser:

```bash
apiscope generate-scenario --base-url http://localhost:3000
apiscope generate-scenario --from-har recording.har --base-url http://localhost:3000
```

## Use it from a coding agent (MCP)

`apiscope mcp` starts an MCP server. Agents such as Claude Code or Cursor can then search captured requests, read insights and route stats, look at dependencies, replay a request and run bounded load tests.

```bash
apiscope mcp            # stdio
apiscope mcp --http     # streamable HTTP
```

## Safe by default

- Binds to `127.0.0.1`. Requests from other websites are refused (Host and Origin checks), so a page you visit can't read your data or start a load test.
- `authorization`, `cookie`, `set-cookie` and every header or query parameter whose name looks like a credential (`token`, `api_key`, `client_secret`, `password` and others) are redacted before anything is stored. Bodies are capped at 64 KB.
- Load tests only target localhost unless you list other hosts in `collector.load.allowRemoteHosts`.
- Adapters never send an ingest token to another machine over an unencrypted connection.
- Adapters turn themselves off when `NODE_ENV=production`. Set `enabled: true` or `APISCOPE_ENABLED=true` to keep them on.

Details are in the [security audit](docs/analysis/security-audit.md).

## Self-hosting for production

The same collector can run as a shared backend for staging or production: ClickHouse storage, token-authenticated ingest, password, OIDC or proxy login for the dashboard, tail sampling that always keeps errors and slow requests, and Valkey for running several replicas.

```mermaid
flowchart LR
    apps["Your services<br/>+ adapters"] -- "token auth" --> lb["Load balancer"]
    otel["OpenTelemetry SDKs"] -- "OTLP" --> lb
    lb --> c1["Collector"]
    lb --> c2["Collector"]
    c1 --> ch[("ClickHouse")]
    c2 --> ch
    c1 <--> valkey[("Valkey<br/>live updates")]
    c2 <--> valkey
    users["Your team"] -- "OIDC / password" --> lb
```

Docker Compose (with HTTPS through Caddy) and a Helm chart are in [`deploy/`](deploy/). Both use a collector image that you build from this repository. Measured performance with 100 million stored requests is in [docs/analysis/performance.md](docs/analysis/performance.md).

## Configuration reference

| Setting | Default | What it does |
| --- | --- | --- |
| `collector.port` | `4620` | Port of the collector and dashboard |
| `collector.allowedHosts` | none | Extra host names allowed to reach the collector, for example behind a dev proxy |
| `collector.maxBodyBytes` | 8 MB | Largest request body the collector accepts |
| `collector.load.allowRemoteHosts` | none | Hosts other than localhost that load tests may target |
| `ci.webServer` | none | Command that starts your app during `apiscope ci` |
| `ci.failOnInsights` | off | Fail CI on `critical` or `warning` insights |
| Adapter `enabled` | on, off in production | Turn an adapter on or off explicitly |
| `APISCOPE_COLLECTOR_URL` | `ws://127.0.0.1:4620` | Where adapters send data |
| `APISCOPE_ENABLED` / `APISCOPE_DISABLED` | unset | Turn adapters on or off without code changes |
| `APISCOPE_INGEST_TOKEN` | unset | Token adapters send to a collector that requires one |

For a shared collector (`apiscope serve`):

| Setting | Default | What it does |
| --- | --- | --- |
| `production.ingestAuth` | none | Per-app tokens for adapters and OpenTelemetry |
| `production.dashboardAuth` | none | Password, OIDC or proxy login |
| `production.trustedProxies` | none | Addresses of your ingress or reverse proxy, needed for login limits per visitor |
| `production.metricsToken` | none | Token for Prometheus to read `/metrics` when the dashboard has a login |
| `production.tls` | none | Key and certificate if the collector serves HTTPS itself |
| `production.tlsTerminatedUpstream` | off | Says that a proxy handles HTTPS |
| `production.liveTransport` | in memory | Valkey for several replicas, with an optional `secret` that signs live events |
| `production.sampling` | keep all | Tail sampling |
| `APISCOPE_MCP_TOKEN` | unset | Token for `apiscope mcp --http` |

## Packages

You install the CLI and one adapter. The other packages are building blocks.

| Package | What it is |
| --- | --- |
| `apiscope` | The CLI: dev collector and dashboard, load tests, CI, scenario generation, MCP server |
| `@apiscope/next` | Next.js adapter |
| `@apiscope/express` | Express adapter |
| `@apiscope/fastify` | Fastify adapter |
| `@apiscope/nestjs` | NestJS adapter |
| `@apiscope/hono` | Hono adapter (Node, Bun, Deno, Workers, Edge) |
| `@apiscope/core` | Request data model and wire protocol |
| `@apiscope/collector` | Collector: storage, live updates, load runs, CI runner |
| `@apiscope/load` | Load generator |
| `@apiscope/advisor` | Rules that turn traffic into insights |
| `@apiscope/adapter-node` | Shared Node.js adapter runtime (database and `fetch` capture) |
| `@apiscope/store-clickhouse` | ClickHouse storage for self-hosting |
| `@apiscope/dashboard` | Dashboard UI |
| `@apiscope/mcp` | MCP server |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
