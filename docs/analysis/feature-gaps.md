# Feature gap analysis

Two comparisons: against [paid observability products](#paid-observability-products), and against [development tools](#development-tools).

## Paid observability products

Date: 2026-12-21, apiscope 0.2.2. The question: what do teams pay for today, what does apiscope already give them for free, and what is missing before it can replace a paid product for a JavaScript API?

### The short answer

- **For finding out why an API is slow, apiscope is already a free alternative.** Tracing with database and `fetch` calls, N+1 detection, CPU profiles, load tests and CI budgets cost nothing and have no volume limit except your own disk.
- **For running production on its own, it is not enough yet.** It does not tell you when something breaks, does not collect logs, and shows errors one by one instead of grouped.
- **Three areas make up most of the difference:** alerts, logs and grouped errors. All three fit the current design, because the collector already stores the requests they build on.

### What it costs elsewhere

Confirmed on the vendor's own pages on 2026-12-21, in US dollars, billed yearly where the vendor offers it.

| What you pay for | Datadog | Sentry | apiscope |
| --- | --- | --- | --- |
| Request tracing | $31 per host and month | 5 million spans included in paid plans, then $2 (Team) or $4 (Business) per million | Free |
| Keeping traces searchable | $1.70 per million spans for 15 days | Part of the span price | Free, you choose how long |
| CPU profiling | $19 per host, or part of APM Enterprise at $40 | $0.0315 per hour, continuous | Free, on demand (not continuous) |
| Database insight | $70 per database host | Part of tracing | Free: queries per request, N+1. No query plans or server metrics |
| Logs | $0.10 per GB plus $1.70 per million indexed | 5 GB included, then $0.50 per GB | **Missing** |
| Error tracking | From $25 for 50,000 errors (not confirmed) | 50,000 errors included in paid plans | Single errors only, **no grouping** |
| Uptime checks | $5 per 10,000 API test runs (not confirmed) | 1 included, then $1 each | **Missing** |
| Alerts | Included | Included | **Missing** |

Sources: [Datadog price list](https://www.datadoghq.com/pricing/list/), [Sentry pricing documentation](https://github.com/getsentry/sentry-docs/blob/master/docs/pricing/index.mdx).

"Free" means no licence cost and no paid tier. You still run the collector, and ClickHouse for larger amounts of data, on your own machines.

<details>
<summary>Other products, prices from third-party articles and search results, not confirmed</summary>

| Product | Reported price |
| --- | --- |
| New Relic | 100 GB per month free, then per GB; full users $99 and up |
| Dynatrace | About $58 per month for a host with 8 GiB of memory |
| Honeycomb | 20 million events free, paid from about $130 per month |
| Grafana Cloud | Pro $19 per month plus usage; k6 with 500 virtual user hours free, then $0.15 per hour |
| SigNoz Cloud | From $49 per month (stated in its own [README](https://github.com/SigNoz/signoz)); the self-hosted community edition is free |
| Better Stack | $29 per responder and month, logs and traces billed separately; free plan with 10 monitors ([1](https://www.usagepricing.com/blueprint/better-stack), [2](https://www.pagerly.io/blog/better-stack-pricing)) |
| Artillery Cloud | Team plan $199 per month ([pricing page](https://www.artillery.io/pricing), seen in search results only); the CLI is free |
| Postman | Free plan for one user since March 2026, Team $19 per user and month ([1](https://apidog.com/blog/postman-pricing-2026/), [2](https://zapro.ai/vendor/postman-pricing/)) |
| Apitally | Sources disagree: from $9 per month with a 14 day trial, or a small free plan |

Treblle and Moesif are left out because the sources contradicted each other.
</details>

### Feature by feature

Legend: **yes**, **partial**, **no**, **?** not confirmed. The apiscope column was checked against the code. The Datadog and Sentry columns describe their paid products, SigNoz its free community edition. Those columns come from public material and general product knowledge, not from a hands-on test, so check a cell before you base a decision on it.

| | apiscope 0.2.2 | Datadog | Sentry | SigNoz community |
| --- | --- | --- | --- | --- |
| Traces with database and outbound calls | yes | yes | yes | yes |
| One view of a request across several services | **no**, trace ids are stored but not joined | yes | yes | yes |
| N+1 detection | yes, with a suggested fix | [yes](https://docs.datadoghq.com/tracing/recommendations/) | yes | ? |
| CPU flamegraph | on demand | continuous | continuous | ? |
| Load tests with budgets, in the same tool | yes | ? | no | no |
| CI fails on slow routes or new findings | yes | ? | ? | no |
| Send a captured request again | yes | ? | ? | ? |
| Works locally without an account | yes | no | [yes, `sentry local`](https://github.com/getsentry/spotlight) | yes, but needs Docker |
| Grouped errors with first and last seen, assign, resolve | **no** | yes | yes | partial, [grouped by service, type and message](https://signoz.io/docs/userguide/exceptions) |
| Readable stack traces from minified code (source maps) | **no** | yes | yes | ? |
| Compare releases | **no** | yes | yes | ? |
| Logs linked to the request | **no** | yes | yes | yes |
| Alerts by mail, Slack or webhook | **no** | yes | yes | yes |
| Uptime and cron checks | **no** | yes | yes | ? |
| Custom metrics and dashboards | **no** | yes | yes | yes |
| Process and host metrics | **no** | yes | partial | yes |
| Browser monitoring and session replay | **no** | yes | yes | no |
| Queue and background job tracing | **no** | yes | yes | yes, through OpenTelemetry |
| Languages other than JavaScript | through OpenTelemetry | yes | yes | yes |
| Roles and an audit log | **no** | yes | yes | no, [roles are listed under Enterprise](https://github.com/SigNoz/signoz) |
| MCP server for coding agents | yes | [yes](https://www.datadoghq.com/newsroom/press-releases/datadog-launches-mcp-server/) | [yes](https://github.com/getsentry/sentry-mcp) | [yes](https://github.com/SigNoz/signoz) |
| Your data stays on your machines | yes | no | self-hosting possible | yes |

### Where paid products stay ahead

Some of what they charge for is not a feature but a service: someone else runs the storage, is on call for it, and has the certificates a large company asks for. They also cover far more languages and hundreds of integrations. apiscope should not claim to replace that. Its strength is depth for JavaScript APIs, from the first local request to the production incident, in one free tool.

### Ranked gaps

Ranked by how much closer each one brings a team to dropping a paid product, against how well it fits the existing design.

| Rank | Gap | What it replaces | What complete means here | Builds on |
| --- | --- | --- | --- | --- |
| P1 | **Alerts** | The reason most teams keep a paid tool: hearing about a problem first | Rules for error rate, latency, traffic loss and new findings, per app and route; webhook, Slack and mail; repeat protection and a "resolved" message; one alert, not one per replica; defined in `apiscope.config.ts` | Route statistics, insights, shared state in Valkey |
| P2 | **Grouped errors** | Sentry's core product | Same errors become one entry with count, first and last seen, affected routes and releases; resolve, ignore, reopen when it returns; source maps; uncaught exceptions outside requests | Captured errors and stack traces |
| P3 | **Logs linked to the request** | Log products billed per GB | `console`, pino and winston, OpenTelemetry logs; shown inside the request; search; the same redaction and retention as requests | Request context in the adapters, both stores |
| P4 | **Traces across services** | Distributed tracing | One waterfall for all apps with the same trace id, search by trace id, service map | Trace ids are already passed on and stored |
| P5 | **Releases** | "Did the last deploy make it worse?" | A version on every request, before and after per route, new errors per release | P2, run comparison |
| P6 | **Uptime and cron checks** | Better Stack, Sentry monitors | HTTP checks from the collector, heartbeat addresses for jobs. Checks from several regions need several collectors | P1 |
| P7 | **Runtime metrics** | Infrastructure basics | Event loop delay, memory, garbage collection and CPU per app, next to the latency they explain | Adapter transport |
| P8 | **Background jobs** | Queue monitoring | BullMQ and similar as their own entries with duration, retries and failures | Span model |
| P9 | **Roles and an audit log** | Enterprise plans | Read-only users, access per app, a record of who changed what | Dashboard login |
| P10 | **Continuous profiling** | Datadog Profiler | Low-overhead sampling in production, flamegraph per route and period | On-demand profiler |
| P11 | **Browser monitoring** | Datadog RUM, Sentry browser SDK | Page timings and errors linked to the API request | P2, P4 |

**Not recommended:** session replay. It records what people do on a page, which brings privacy duties, a lot of storage and a second product to maintain, and it adds little to understanding an API.

P1 to P4 belong together. With them, a team that runs JavaScript APIs could handle errors, logs, traces and alerts without a paid product. P1 comes first because apiscope already knows when a route gets slow or starts failing, but can't tell anyone.

## Development tools

Date: 2026-12-19. Compared against competitors (k6, Artillery, autocannon, Sentry and Spotlight, Grafana Tempo and Jaeger, SigNoz and HyperDX, Encore's dev dashboard, Postman, Bruno and Hoppscotch, Treblle and Apitally, Laravel Telescope, rack-mini-profiler and Bullet) and against what a JavaScript developer expects on first use. Every "missing" claim was checked against the code.

### Where apiscope already leads

- Zero-config local inspector **and** a coordinated-omission-safe load engine **and** CI budgets in one tool. No competitor combines all three.
- Route registry discovered from the framework, not from traffic.
- Plain-language advisor with paste-ready, framework-specific fixes (uncompressed responses, missing cache headers, N+1 queries, sequential outbound calls and more).
- DB instrumentation with N+1 detection, on-demand CPU flamegraphs, OTLP in and out, an MCP server, and a self-hostable production mode from the same codebase.

### Capability matrix

Legend: **yes** present, **partial**, **no** missing, **n/a** out of scope for that tool.

| Capability | apiscope 0.1 | apiscope 0.2 | k6 | Artillery | Sentry / Spotlight | Encore dev dash | Postman / Bruno | Telescope |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Local request inspector | yes | yes | n/a | n/a | yes | yes | n/a | yes |
| Request replay ("send again") | no | yes | n/a | n/a | no | yes | yes | no |
| Copy as cURL / fetch | no | yes | n/a | n/a | no | yes | yes | no |
| Search and filters | partial | yes | n/a | n/a | yes | yes | n/a | yes |
| Stack traces for errors | partial | yes | n/a | n/a | yes | yes | n/a | yes |
| Expected status / checks in load tests | no | yes | yes | yes | n/a | n/a | yes | n/a |
| Per-target thresholds | no | yes | yes | yes | n/a | n/a | n/a | n/a |
| HAR import / export | no | yes | yes | yes | no | no | yes | no |
| CI starts the app (`webServer`) | no | yes | no | no | n/a | yes | partial | n/a |
| CI job summary | partial | yes | yes | partial | yes | n/a | partial | n/a |
| Production-safe adapter gating | no | yes | n/a | n/a | yes | yes | n/a | yes |
| MCP tools for insights | no | yes | no | no | yes | yes | yes | no |
| Clear captured data | no | yes | n/a | n/a | yes | yes | n/a | yes |

### Ranked gaps for development

Ranked by adoption impact against integration effort. "Now" items shipped in 0.2.0. The status column was checked against the code of 0.2.2. "Inspector" in older entries is the Requests area of today.

| Rank | Gap | Why it matters | Priority | Status |
| --- | --- | --- | --- | --- |
| 1 | **Load tests that treat 4xx honestly**: `expect` status per target, unexpected-status rate, per-target assertions, generated scenarios that keep `content-type`/`accept` | A scenario that returns 401 or 415 currently passes CI with fast, wrong numbers. That contradicts the "honest numbers" promise. | Now | Shipped in 0.2.0 |
| 2 | **Replay and copy as cURL / fetch** in Requests, query string captured | First thing a developer looks for in a request inspector; turns viewing into a debugging loop. | Now | Shipped in 0.2.0 |
| 3 | **Server-side search and filters, pause and clear** | The Inspector only filters a 2000-span client buffer; unusable after a few minutes of traffic. | Now | Shipped in 0.2.0 |
| 4 | **Actionable errors**: rendered stack traces with editor links, Express error capture, Next.js error merged into its request span | Express records no errors today; Next.js creates a phantom 0 ms span. | Now | Shipped in 0.2.0 |
| 5 | **Onboarding that cannot fail**: `APISCOPE_COLLECTOR_URL`, adapters disabled in production by default, package-manager-aware hints, connected apps survive a dashboard reload, correct generated import | Day-one and deploy-day failures: dashboard says "no adapter connected" while traffic flows; a dev dependency imported statically breaks pruned production installs. | Now | Shipped in 0.2.0 |
| 6 | **CI end to end**: `ci.webServer`, collector started before the app, Markdown job summary, `--scenario` filter, optional fail on critical insights | Route drift and span capture in CI cannot work today because the collector starts after the app on a random port. | Now | Shipped in 0.2.0 |
| 7 | **HAR export and import** (`generate-scenario --from-har`) | The common format for sharing reproductions and seeding load tests from real browser sessions. | Now | Shipped in 0.2.0 |
| 8 | **MCP parity**: insights, route stats, dependencies, filtered search, replay; real server version | Coding agents are a growth channel and the advisor output is the most useful thing they can read. | Now | Shipped in 0.2.0 |
| 9 | Load-run time series and cancel | Results are final aggregates only; a running test cannot be stopped. | Next | Open |
| 10 | Logs correlated to a request | Spotlight, Telescope, Encore all show logs per request. | Next | Open |
| 11 | Route detail view (histogram, slowest requests, "load test this route") | Natural drill-down from the Routes table. | Next | Shipped in 0.2.0 |
| 12 | Distributed trace view across apps | Trace ids already propagate; no cross-service waterfall yet. | Next | Open |
| 13 | Lighter cross-platform install (lazy-load production-only native modules, Windows and macOS smoke jobs) | Faster `npx apiscope dev`, fewer native install failures. | Next | Open |
| 14 | Per-package READMEs and runnable examples | npm pages for adapters were empty. | Next | READMEs shipped in 0.2.1, runnable examples open |
| 15 | `.env` loading and `env:` references in scenario headers | Tokens for load tests without hard-coding. | Next | Open |
| 16 | Multi-step flows with variable capture and data files | Artillery and k6 standard feature. | Next | Open |
| 17 | OpenAPI export and import | Encore and Treblle generate API docs from observed traffic. | Later | Open |
| 18 | Frontend correlation toolbar | Browser-to-server timing badge. | Later | Open |
| 19 | Alerts in self-hosted mode | Expected from a production backend. | Later | Open |
| 20 | Richer run comparison | Status and per-target deltas, overlaid histograms. | Later | Open |
| 21 | Runtime detection for Express, Fastify and NestJS on Bun and Deno | Currently reported as `node`. | Later | Open |
| 22 | Next.js Edge runtime spans | Edge is skipped today. | Later | Open |

### Smaller defects found during the analysis

| Defect | Location | Status |
| --- | --- | --- |
| Generated load config imports from `@apiscope/cli` instead of `apiscope` | `dashboard/src/views/LoadView.tsx` | Fixed in 0.2.0 |
| MCP reports server version `0.0.0` | `mcp/src/server.ts` | Fixed in 0.2.0 |
| Next.js `onRequestError` records a separate 0 ms span | `next/src/instrumentation.ts` | Fixed in 0.2.0 |
| Overview loses connected apps after a dashboard reload | `dashboard/src/lib/live.ts` | Fixed in 0.2.0 |
| CI route drift can never fire | `cli/src/ci.ts` | Fixed in 0.2.0 |
| Hono reports an `HTTPException` with a 4xx status as `500` | `hono/src/adapter.ts` | Fixed in 0.2.0 |
| Fastify, NestJS and Hono attach an error to 4xx spans, Express does not; "errors only" fills with expected `404`s | adapter packages | Fixed in 0.2.0: every adapter attaches `error` only to responses with status 500 or higher |
| Inspector `j`/`k` navigation skips a row when keys are pressed quickly | `dashboard/src/views/Inspector.tsx` | Fixed in 0.2.0 |
