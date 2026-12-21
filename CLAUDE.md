# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What apiscope is

A free, MIT, dev-time API observability and load-testing tool for JavaScript frameworks (Next.js App and Pages Router, Express, Fastify, NestJS, Hono). An in-process adapter streams every request (with its database and `fetch` child spans) to a local collector; the collector stores them, serves a dashboard, runs load tests out of process, and powers a headless CI mode with latency budgets. The same codebase is a self-hostable production backend (ClickHouse, auth, tail sampling, Valkey fan-out). Release notes, one file per version: `docs/releases/`. Open feature gaps and their ranking: `docs/analysis/feature-gaps.md`. `docs/superpowers` holds historical design documents that no longer match the code.

## Commands

pnpm 12 monorepo, Node >= 24.

```bash
pnpm install
pnpm build          # pnpm -r build     (tsdown per package, vite for the dashboard)
pnpm typecheck      # pnpm -r typecheck (tsc --noEmit)
pnpm test           # pnpm -r test      (vitest per package, Playwright for the dashboard)
pnpm changeset      # every change to a published package needs one
```

One package, one file, one test:

```bash
pnpm --filter @apiscope/collector test
pnpm --filter @apiscope/collector test test/shutdown.test.ts
pnpm --filter @apiscope/core test -t "accepts a valid span"
pnpm --filter @apiscope/hono run smoke:bun     # Bun runtime smoke test
```

Packages consume each other's `dist`, so run `pnpm build` (or build the dependency) before testing a package against a changed dependency.

Dashboard (`packages/dashboard`):

```bash
pnpm --filter @apiscope/dashboard dev                       # vite dev server
pnpm --filter @apiscope/dashboard test                      # builds, starts seeded collectors on 4655/4656, runs Playwright
pnpm --filter @apiscope/dashboard exec playwright test -g "snapshot" --update-snapshots
```

`PLAYWRIGHT_CHROMIUM_EXECUTABLE` points Playwright at a preinstalled Chromium. Visual snapshots are committed for Linux only (`e2e/dashboard.spec.ts-snapshots/*-linux.png`).

Integration tests that need containers (Postgres, MySQL, MongoDB, Valkey, ClickHouse via testcontainers) are skipped with `APISCOPE_SKIP_CONTAINERS=true`. The ClickHouse conformance suite can instead run against an existing server with `APISCOPE_CLICKHOUSE_URL` (plus `APISCOPE_CLICKHOUSE_USER` / `APISCOPE_CLICKHOUSE_PASSWORD`), the Valkey tests against `APISCOPE_VALKEY_URL`. The Helm and Compose tests in `packages/cli/test/deploy.test.ts` skip themselves when `helm` or `docker compose` is not installed.

Run the product locally: `node packages/cli/dist/cli.js dev` starts the collector and dashboard on `127.0.0.1:4620`.

## Architecture

**One codebase, two modes.** Dev mode is production mode with every seam set to its zero-config default. Consumers code against these interfaces, resolved from config at startup, never against a concrete backend:

| Seam | Dev default | Production |
|---|---|---|
| `SpanStore` (async) | SQLite row-count ring buffer (`collector/src/store.ts`) | ClickHouse `MergeTree` + `TTL` (`store-clickhouse`) |
| `IngestAuthenticator` | none (loopback) | per-app token, or mTLS + token |
| `DashboardAuthenticator` | none (loopback) | sessions, OIDC, or trusted-proxy header |
| `LiveTransport` | in-process hub | Valkey pub/sub (multi-replica), optionally signed |
| `SharedState` (login throttle, revoked sessions, load-run lock) | in-process | Valkey, falls back to per-process when it is unreachable |
| `Sampler` | keep-all | tail-based |

`production.*` in `packages/cli/src/config.ts` selects the production side; secrets are `env:NAME` or `file:/path` references resolved in `cli/src/secrets.ts`. Both stores must pass the shared conformance suite in `collector/src/testing/store-conformance.ts`; a store change goes there first.

**Runtime topology:** adapter (in-process, passive) → span stream (WebSocket for Node runtimes, HTTP batch for Edge, OTLP accepted too) → collector → `SpanStore` → dashboard (live over WebSocket) / CI report / MCP server.

**Package layering** (`@apiscope/*`, the CLI publishes as `apiscope`):

- `core`: zero runtime dependencies. Span model, versioned wire protocol (currently `1`) with strict decode validation, size bounds for every received field (`bounds.ts`), redaction and body capping, drop-oldest span buffer, W3C trace-context ids.
- `adapter-node` ← `express`, `fastify`, `next`, `nestjs`: WebSocket transport with reconnect, `AsyncLocalStorage` span context, undici / `diagnostics_channel` fetch spans, database driver instrumentation (n+1 detection), CPU profiling.
- `hono` depends on `core` only and must not import any `node:*` module (it runs on Node, Bun, Deno and Edge).
- `advisor`: pure-function rules over captured spans that produce the ranked findings shown in the dashboard and used by `ci.failOnInsights`. The collector runs them once per app. Imports `core` types only.
- `load`: `worker_threads` + undici pools + HDR histograms.
- `collector`: `node:http` + `ws`. Ingest, stores, live hub, auth, sampling, OTLP, replay, load orchestration, insights, static dashboard serving.
- `cli` (`apiscope`): `defineConfig`, config validation, `dev`, `ci`, onboarding, binary packaging. Resolves the dashboard from `@apiscope/dashboard/dist`.
- `dashboard`: React 19 + Vite + zustand, shipped as static files that the collector serves.
- `mcp`: MCP server over the collector API.

**Load generation always runs out of process over real HTTP** in collector worker threads, never in the app's event loop. The open (fixed-RPS) model measures latency from the intended send time to avoid coordinated omission; a regression test guards this. Requests in flight are capped per worker; requests that could not be sent are counted as `droppedRequests` and fail every budget above `droppedRequestsMax` (default 0).

**Self-hosting:** `deploy/compose` (Caddy terminates TLS) and `deploy/helm/apiscope`. No public collector image exists, both use one built from the `Dockerfile`.

## Invariants

- Adapters never throw into or block the host app. Every hook body is wrapped; an unreachable collector degrades to a silent no-op. Spans buffer, then drop oldest while counting `droppedCount`, which the dashboard shows.
- Wire-protocol version mismatches return an explicit, actionable error, never a crash. Codecs are property-tested with fast-check.
- HTTP methods are free-form tokens end to end (capture, route registry, load generation, OTLP). No method allowlist anywhere, including QUERY.
- Tail sampling never drops errors or slow outliers; the base probability applies only to the rest. Drop and sample counts are always metered.
- Ingest data is untrusted, also with a valid token: bound every size and count, never let one connection's error reach the process, and key everything stored or aggregated by app. Ids belong to the app that used them first.
- Whatever adds a new path for captured URLs, headers or bodies (adapter, OTLP, HAR, scenarios) must go through the redaction in `core/src/redact.ts`. Redaction is on by default and matches header and parameter names by pattern; body cap 64 KB per direction; payload capture defaults to headers. Load targets are restricted to localhost unless allowlisted.
- Adapters never send an ingest token over an unencrypted connection to a remote host unless `allowInsecureTransport` is set.
- Adapters attach `error` only to responses with status >= 500.
- The dashboard's load builder never owns state: it exports copy-pasteable `apiscope.config.ts`, which stays the single source of truth for dev and CI.
- CI exit codes: 0 pass, 1 assertion/diff/drift failure, 2 runtime error. Config validation errors name the exact path (e.g. `ci.scenarios[0].assertions.p95MaxMs`).

## Conventions

- No code comments; use readable names instead.
- TypeScript `strict` plus `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` (`tsconfig.base.json`). ESM sources, dual ESM + CJS output.
- Conventional commits. Changesets drive versioning; `@apiscope/*` and `apiscope` are a linked group. Publishing is a manual step by the maintainer, described in `CONTRIBUTING.md`; write `docs/releases/<version>.md` for users before that.
- Feature work is test-first: failing test, confirm the failure reason, implement, confirm it passes.
- Verify a framework's current API via Context7 before changing an adapter. Peer ranges keep old majors and add new ones (for example `hono: ^4.8.0 || ^5.0.0`).
- The Next.js fixture under `packages/next/fixtures` is private and never published.

## Dashboard design language

The dashboard draws the API itself and is organised by task, not by data type. The recognisable element is the stroke: everything that happened is a stroke on a line.

- **Scope** (`components/Scope.tsx`, canvas): the last minute, one lane per route on Now (at most five, picked by attention, then "n more routes"), a single lane elsewhere. Up is answered, height is duration on a log scale (`durationShare` in `lib/lanes.ts`), down is a server error.
- **Request print** (`components/RequestPrint.tsx`): one request as a line from start to finish, database calls above it, HTTP calls below it, a status mark at the end. Used on the request detail and beside each finding. `LaneSample` is the same language in table size. Reuse these before adding another chart type.
- **Structure:** five areas sit on softkeys `1`–`5` in the top bar (bottom bar up to 760px): Now, Requests, Routes, Load tests, System. Routing is hash-based (`lib/router.ts`); 0.1 URLs (`#/insights`, `#/inspector/:id`, `#/runs/:id`, `#/flamegraph`, `#/dependencies`, `#/config`) redirect via `resolveLegacyPath`.
- **Signals by colour and shape, always both:** ok = green dot, slow = yellow triangle, client error = yellow ring, server error = red diamond, database = blue solid, HTTP = violet hatched. `requestSignal` in `lib/format.ts` classifies, `components/Signal.tsx` renders, `[data-signal]`, `[data-status]` and `[data-tone]` draw the mark via `::before`. The slow threshold comes from the collector (`slowRequestMs` in `/api/insights`). These colours are never used for anything else; everything without a state stays neutral.
- **Readability:** every text keeps a contrast of at least 4.5:1 in both themes, an e2e test measures it. Check new colours for colour blindness. Tokens live in `src/styles/tokens.css`, all styling in `src/styles/base.css`.
- **Surfaces:** the page is flat. Only charts, code and stack traces sit in a `.glass` panel, which follows the theme.
- **Order:** what needs action comes first (findings by urgency, routes by attention, budgets before percentiles). One primary button per screen.
- **Type:** Archivo Variable for the interface (`font-stretch` for hierarchy, tabular numerals), Martian Mono only for code and stack traces.
- **Copy:** areas open with a sentence built from the data ("Half took under 13 ms, one in twenty took longer than 415 ms"), actions say what happens ("Show the fix", "Take the sample"). No eyebrow labels, uppercase labels, middot meta strings, icon tiles or decorative glow.
- **Motion:** keyboard actions are never animated. Keys press with `transform` + `scale(0.98)`, hover is gated by `(hover: hover) and (pointer: fine)`, entrances use transitions with `@starting-style` and the `--ease-out` / `--ease-drawer` curves. `prefers-reduced-motion` turns all motion off, including the light-up of new strokes. Empty, data-loss (`droppedCount`) and disconnected-adapter states are explicit designs.
