# Feature gap analysis

Date: 2026-12-19. Compared against competitors (k6, Artillery, autocannon, Sentry and Spotlight, Grafana Tempo and Jaeger, SigNoz and HyperDX, Encore's dev dashboard, Postman, Bruno and Hoppscotch, Treblle and Apitally, Laravel Telescope, rack-mini-profiler and Bullet) and against what a JavaScript developer expects on first use. Every "missing" claim was checked against the code.

## Where apiscope already leads

- Zero-config local inspector **and** a coordinated-omission-safe load engine **and** CI budgets in one tool. No competitor combines all three.
- Route registry discovered from the framework, not from traffic.
- Plain-language advisor with paste-ready, framework-specific fixes (uncompressed responses, missing cache headers, N+1 queries, sequential outbound calls and more).
- DB instrumentation with N+1 detection, on-demand CPU flamegraphs, OTLP in and out, an MCP server, and a self-hostable production mode from the same codebase.

## Capability matrix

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

## Ranked gaps

Ranked by adoption impact against integration effort. "Now" items shipped in 0.2.0; "Next" and "Later" stay on the roadmap.

| Rank | Gap | Why it matters | Priority | Status |
| --- | --- | --- | --- | --- |
| 1 | **Load tests that treat 4xx honestly**: `expect` status per target, unexpected-status rate, per-target assertions, generated scenarios that keep `content-type`/`accept` | A scenario that returns 401 or 415 currently passes CI with fast, wrong numbers. That contradicts the "honest numbers" promise. | Now | Shipped in 0.2.0 |
| 2 | **Replay and copy as cURL / fetch** in the Inspector, query string captured | First thing a developer looks for in a request inspector; turns viewing into a debugging loop. | Now | Shipped in 0.2.0 |
| 3 | **Server-side search and filters, pause and clear** | The Inspector only filters a 2000-span client buffer; unusable after a few minutes of traffic. | Now | Shipped in 0.2.0 |
| 4 | **Actionable errors**: rendered stack traces with editor links, Express error capture, Next.js error merged into its request span | Express records no errors today; Next.js creates a phantom 0 ms span. | Now | Shipped in 0.2.0 |
| 5 | **Onboarding that cannot fail**: `APISCOPE_COLLECTOR_URL`, adapters disabled in production by default, package-manager-aware hints, connected apps survive a dashboard reload, correct generated import | Day-one and deploy-day failures: dashboard says "no adapter connected" while traffic flows; a dev dependency imported statically breaks pruned production installs. | Now | Shipped in 0.2.0 |
| 6 | **CI end to end**: `ci.webServer`, collector started before the app, Markdown job summary, `--scenario` filter, optional fail on critical insights | Route drift and span capture in CI cannot work today because the collector starts after the app on a random port. | Now | Shipped in 0.2.0 |
| 7 | **HAR export and import** (`generate-scenario --from-har`) | The common format for sharing reproductions and seeding load tests from real browser sessions. | Now | Shipped in 0.2.0 |
| 8 | **MCP parity**: insights, route stats, dependencies, filtered search, replay; real server version | Coding agents are a growth channel and the advisor output is the most useful thing they can read. | Now | Shipped in 0.2.0 |
| 9 | Load-run time series and cancel | Results are final aggregates only; a running test cannot be stopped. | Next | Open |
| 10 | Logs correlated to a request | Spotlight, Telescope, Encore all show logs per request. | Next | Open |
| 11 | Route detail view (histogram, slowest requests, "load test this route") | Natural drill-down from the Routes table. | Next | Open |
| 12 | Distributed trace view across apps | Trace ids already propagate; no cross-service waterfall yet. | Next | Open |
| 13 | Lighter cross-platform install (lazy-load production-only native modules, Windows and macOS smoke jobs) | Faster `npx apiscope dev`, fewer native install failures. | Next | Open |
| 14 | Per-package READMEs and runnable examples | npm pages for adapters are empty. | Next | Open |
| 15 | `.env` loading and `env:` references in scenario headers | Tokens for load tests without hard-coding. | Next | Open |
| 16 | Multi-step flows with variable capture and data files | Artillery and k6 standard feature. | Next | Open |
| 17 | OpenAPI export and import | Encore and Treblle generate API docs from observed traffic. | Later | Open |
| 18 | Frontend correlation toolbar | Browser-to-server timing badge. | Later | Open |
| 19 | Alerts in self-hosted mode | Expected from a production backend. | Later | Open |
| 20 | Richer run comparison | Status and per-target deltas, overlaid histograms. | Later | Open |
| 21 | Runtime detection for Express, Fastify and NestJS on Bun and Deno | Currently reported as `node`. | Later | Open |
| 22 | Next.js Edge runtime spans | Edge is skipped today. | Later | Open |

## Smaller defects found during the analysis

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
