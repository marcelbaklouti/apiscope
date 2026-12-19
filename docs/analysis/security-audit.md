# Security audit

Date: 2026-12-19. Scope: every package under `packages/`, `deploy/`, `Dockerfile`, `.github/workflows`.

Each finding below lists severity, location, the exploit scenario that was verified, and the fix. Every finding is fixed in 0.2.0. Upgrade notes for the changes that need configuration are in `docs/releases/0.2.0.md`.

## Summary

| ID | Severity | Finding | Status |
| --- | --- | --- | --- |
| F1 | Critical | Cross-site `POST /api/load-runs` executes an arbitrary local module via `hooksModule` | Fixed |
| F2 | High | Load-target allowlist (`allowRemoteHosts`) is supplied by the caller: SSRF and drive-by load generation | Fixed |
| F3 | High | Cross-site WebSocket hijacking of `/ws/live` and `/ws/ingest` | Fixed |
| F4 | High | DNS rebinding: no `Host` validation on the loopback collector | Fixed |
| F5 | High | Unhandled exceptions crash the collector (pre-auth) | Fixed |
| F6 | High | OIDC mode admits every identity the issuer authenticates | Fixed |
| F7 | High | Proxy auth trusts the identity header from any client | Fixed |
| F8 | Medium | Unbounded request bodies, WebSocket payloads and profiling duration | Fixed |
| F9 | Medium | Redaction gaps (API-key headers, query-string secrets in child-span URLs) | Fixed |
| F10 | Medium | gRPC OTLP receiver and exporter always run in plaintext | Fixed |
| F11 | Medium | Ingest auth `none` allowed on public binds; first-party clients cannot send a token | Fixed |
| F12 | Medium | MCP: unrestricted load tool and DNS-rebindable HTTP transport | Fixed |
| F13 | Medium | Weak or placeholder session secrets accepted; JWT verify without algorithm pinning | Fixed |
| F14 | Medium | Valkey credentials silently dropped | Fixed |
| F15 | Medium | Container runs as root; Helm chart without `securityContext` | Fixed |
| F16 | Low | OIDC state not bound to the browser; pending-state flooding | Fixed |
| F17 | Low | Password login: username enumeration timing, no throttling, login CSRF | Fixed |
| F18 | Low | `/metrics` label cardinality unbounded | Fixed |
| F19 | Low | Profiling channel spoofing (predictable request ids) | Fixed |
| F20 | Low | Generated scenarios can leak captured bodies; unescaped `baseUrl` in generated TypeScript | Fixed |
| F21 | Low | Local database created without `.gitignore` | Fixed |
| F22 | Low | GitHub Actions pinned by tag, broad token permissions | Fixed |
| F23 | Low | pg instrumentation changes the return type of `query()` for submittables | Fixed |
| F24 | Info | Token length leak in ingest token compare; ClickHouse identifier not validated | Fixed |
| A1 | High (build-time only) | `tar` advisories via `@yao-pkg/pkg` | Fixed |

## Findings

### F1 Critical: arbitrary module execution through `POST /api/load-runs`

- **Location:** `collector/src/index.ts` (body parsed whatever the `Content-Type`), `collector/src/load-runs.ts`, `load/src/worker-loop.ts` (`import(pathToFileURL(scenario.hooksModule))`).
- **Exploit:** while `apiscope dev` runs, any web page can send a CORS "simple request" (`content-type: text/plain`, `mode: 'no-cors'`) to `http://127.0.0.1:4620/api/load-runs` with `scenario.hooksModule` pointing at a file the browser downloaded earlier. The collector answered `202` and executed the module.
- **Fix:** `hooksModule` and `allowRemoteHosts` are rejected from the HTTP API and MCP; they are only honoured from the trusted `apiscope.config.ts` loaded by the CLI. The request body is validated against a strict schema. Every state-changing route requires `Content-Type: application/json`, which forces a CORS preflight that the collector never approves.

### F2 High: caller-controlled load-target allowlist

- **Location:** `collector/src/load-runs.ts`, `load/src/safety.ts`, `mcp/src/server.ts` (passthrough scenario schema).
- **Exploit:** the same cross-site request with `baseUrl: 'https://victim.example'` and `allowRemoteHosts: ['victim.example']` turns the developer machine into a load generator. In production, any dashboard user could target cluster-internal services or the cloud metadata endpoint.
- **Fix:** the allowlist comes only from server-side configuration (`collector.load.allowRemoteHosts`). API and MCP runs are bounded (workers, rate, concurrency, duration, target count) and only one run executes at a time.

### F3 High: cross-site WebSocket hijacking

- **Location:** `collector/src/websocket.ts` (no `Origin` check on upgrade).
- **Exploit:** `new WebSocket('ws://127.0.0.1:4620/ws/live')` from any web page streamed every captured span; `/ws/ingest` accepted forged spans and route registries.
- **Fix:** upgrades with a foreign `Origin` are refused. `/ws/ingest` refuses any request that carries an `Origin` header at all, since adapters never send one and browsers always do.

### F4 High: DNS rebinding

- **Location:** `collector/src/server.ts`, `collector/src/websocket.ts`.
- **Exploit:** a rebound hostname reached the API with `Host: evil.example:4620` and could read captured traffic same-origin.
- **Fix:** the collector answers `421` when the `Host` header names an unknown host. On a loopback bind, `127.0.0.1`, `localhost` and `[::1]` are accepted, plus every entry of `collector.allowedHosts`. On a non-loopback bind the check applies as soon as `collector.allowedHosts` is configured; without it, a public bind relies on ingest and dashboard authentication. Only the hostname is compared, not the port. Responses carry `X-Content-Type-Options: nosniff`, `Content-Security-Policy: frame-ancestors 'none'`, `Cross-Origin-Resource-Policy: same-origin` and `Referrer-Policy: no-referrer`.

### F5 High: collector crash on malformed input

- **Locations and triggers:** request target `http://[zz/` (`new URL` throws before routing), malformed percent-encoding in static and API paths, OTLP JSON `{}` (`resourceSpans is not iterable`), a flamegraph nested ~20k levels (recursive validation overflows the stack), and store failures in WebSocket and gRPC ingest without `.catch`.
- **Fix:** the request and upgrade listeners are wrapped and answer `400`/`500`; percent-decoding is safe; OTLP JSON is shape-validated; flamegraph validation is iterative with depth and node limits; every detached promise has a `.catch`.

### F6 High: OIDC admits any identity

- **Location:** `collector/src/auth/dashboard-auth.ts`.
- **Fix:** OIDC configuration requires an authorization policy (`allowedEmails`, `allowedDomains` or `allowedSubjects`); startup fails without one.

### F7 High: proxy header trusted from any client

- **Location:** `collector/src/auth/dashboard-auth.ts`.
- **Fix:** proxy mode requires `trustedProxies` (IP addresses or CIDR ranges); the identity header is only honoured when the socket peer is inside that list.

### F8 Medium: unbounded sizes

- **Location:** `collector/src/server.ts` (`readRawBody`), pre-auth `POST /auth/login`, WebSocket `maxPayload` (100 MiB default), profile `durationMs`.
- **Fix:** per-route body limits (login 8 KB, ingest and OTLP 8 MB by default, configurable) answering `413`; WebSocket `maxPayload` 8 MB; profile duration clamped to 1-60 s.

### F9 Medium: redaction gaps

- **Location:** `core/src/constants.ts`, `adapter-node/src/undici.ts`.
- **Fix:** default redaction now also covers `proxy-authorization`, `x-api-key`, `api-key`, `x-auth-token`, `x-access-token`, `x-csrf-token`, `x-xsrf-token`, `x-amz-security-token`, `x-goog-api-key`. Query-string values of sensitive parameters (`token`, `access_token`, `api_key`, `apikey`, `key`, `secret`, `password`, `signature`, `sig`, `code`) are redacted in captured URLs, keeping the keys.

### F10 Medium: plaintext gRPC

- **Location:** `collector/src/otlp/receiver-grpc.ts`, `collector/src/otlp/exporter.ts`.
- **Fix:** the receiver uses the configured TLS key and certificate; the exporter uses TLS for `https://` endpoints.

### F11 Medium: ingest auth on public binds

- **Location:** `cli/src/cli.ts`, adapter transports, `mcp/src/client.ts`.
- **Fix:** a non-loopback bind with ingest auth `none` refuses to start unless `allowInsecure` is set. Adapters accept `ingestToken` (or `APISCOPE_INGEST_TOKEN`) and send it as `Authorization: Bearer`.

### F12 Medium: MCP

- **Location:** `mcp/src/server.ts`, `mcp/src/http.ts`.
- **Fix:** `run_load_scenario` has an explicit bounded schema without `hooksModule`/`allowRemoteHosts`; the HTTP transport validates `Host` and `Origin`.

### F13 Medium: session secrets

- **Location:** `collector/src/auth/session.ts`, `deploy/compose/.env.example`, `deploy/helm/apiscope/values.yaml`.
- **Fix:** secrets shorter than 32 bytes or equal to a known placeholder are refused at startup; `jwtVerify` pins `HS256`, issuer and audience; the Helm chart requires the secret.

### F14 Medium: Valkey credentials

- **Location:** `collector/src/live/valkey-transport.ts`.
- **Fix:** URL userinfo is passed to Glide as credentials; `valkeys://` enables TLS.

### F15 Medium: container and Helm hardening

- **Fix:** the image runs as the distroless `nonroot` user; the chart sets a restrictive pod and container `securityContext`, disables service-account token mounting and defaults the image tag to the chart `appVersion`.

### F16 Low: OIDC state

- **Fix:** state, PKCE verifier and nonce live in a short-lived signed `HttpOnly` cookie and are compared on callback; the ID token nonce is checked.

### F17 Low: password login

- **Fix:** unknown users are verified against a dummy hash; failed attempts are throttled per client address; `application/json` is required.

### F18 Low: metrics cardinality

- **Fix:** the `app` label is capped to a fixed number of distinct values; the overflow is reported as `other`.

### F19 Low: profiling channel spoofing

- **Fix:** profile request ids are random 128-bit values and a result is accepted only from the socket the request was sent to.

### F20 Low: generated configuration

- **Fix:** generated TypeScript uses `JSON.stringify` for every string; bodies are omitted unless they were captured and contain no secret-looking keys.

### F21 Low: local data at rest

- **Fix:** `.apiscope/` is created with mode `0700` and gets a `.gitignore` for database files.

### F22 Low: GitHub Actions

- **Fix:** every action is pinned to a commit SHA, workflows default to `contents: read`, write permissions are granted per job, checkout does not persist credentials.

### F23 Low: pg submittables

- **Location:** `adapter-node/src/db/pg.ts`.
- **Fix:** query arguments with a `submit` function (cursors, streams) pass through untouched.

### F24 Info

- Ingest token comparison hashes both sides before `timingSafeEqual`, removing the length oracle.
- The ClickHouse database name is validated as an identifier.

### A1 Build-time dependency advisories

`pnpm audit` reported `tar` advisories reached only through `@yao-pkg/pkg` (binary packaging on the release runner). An override pins `tar` to a patched release. `pnpm audit --prod` reports no known vulnerabilities.

## Invariants verified as holding

- Redaction of `authorization`, `cookie`, `set-cookie` on every adapter.
- 64 KB body cap on the adapter side (UTF-8 safe).
- Static asset serving is not vulnerable to path traversal.
- Dashboard does not render captured data as HTML (no `dangerouslySetInnerHTML`, no dynamic `href`).
- SQLite queries are parameterized; ClickHouse uses typed parameters.
- Session cookies are `HttpOnly`, `Secure`, `SameSite=Lax`.
- No secrets in logs; `/api/meta` only exposes allow-listed fields.
- Workflows have no `pull_request_target` and no untrusted expression interpolation in `run:`.
