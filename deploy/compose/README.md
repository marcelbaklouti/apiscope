# apiscope docker-compose self-host

One-command self-host: `docker compose up --build` builds the collector image from this repository and starts a Caddy reverse proxy, the collector, ClickHouse, and Valkey together. The collector uses the ClickHouse store, the Valkey live transport, tail sampling, and a password-protected dashboard. Caddy terminates TLS on port 443 and is the only service reachable from other machines.

## Setup

1. Copy `.env.example` to `.env` and fill in real values:

   ```bash
   cp .env.example .env
   ```

2. Generate an argon2id password hash for the dashboard admin user (run from `packages/collector`, where `argon2` is installed):

   ```bash
   node -e "import('argon2').then(a=>a.hash(process.argv[1])).then(console.log)" 'your-password'
   ```

   docker compose's `.env` file parser treats `$` as variable-substitution syntax, so every literal `$` in the hash must be escaped as `$$` before it goes into `.env` — otherwise the hash is silently corrupted with no error at login time:

   ```bash
   node -e "import('argon2').then(a=>a.hash(process.argv[1])).then(h=>console.log(h.split('\$').join('\$\$')))" 'your-password'
   ```

   Paste the resulting `$$argon2id$$...` string into `APISCOPE_DASHBOARD_PASSWORD_HASH` in `.env`. Run `docker compose config` afterward and confirm the rendered `APISCOPE_DASHBOARD_PASSWORD_HASH` value matches the real hash (single `$`, not blanked-out segments) before starting the stack.

3. Generate the passwords, secrets and tokens:

   ```bash
   openssl rand -hex 32
   ```

   Use a separate value for each of `CLICKHOUSE_PASSWORD`, `VALKEY_PASSWORD`, `APISCOPE_INGEST_TOKEN_WEB`, `APISCOPE_SESSION_SECRET` and `APISCOPE_METRICS_TOKEN`. `VALKEY_PASSWORD` becomes part of a URL, so keep it hexadecimal.

   `docker compose` refuses to start while any of these is empty, and the collector refuses a session secret shorter than 32 bytes or one that looks like a placeholder.

4. Set the address and the certificate:

   | Variable | Default | Meaning |
   |---|---|---|
   | `APISCOPE_DOMAIN` | `localhost` | Host name or IP address that browsers and adapters use. |
   | `APISCOPE_TLS_ISSUER` | `internal` | `internal` issues a certificate from Caddy's own CA. An email address requests a public certificate from Let's Encrypt instead, which needs a public domain that resolves to this host and port 443 reachable from the internet. |

5. Start the stack:

   ```bash
   docker compose up --build
   ```

   Run it from a checkout of this repository, because there is no public collector image. After updating the checkout, run the same command again.

Open `https://<APISCOPE_DOMAIN>` for the dashboard. ClickHouse and Valkey are only reachable inside the compose network. The collector's own port `4620` is published on `127.0.0.1` only, for apps on the same host. ClickHouse data persists in the `clickhouse-data` named volume, certificates in `caddy-data`.

Port 80 is not published. A plaintext `http://` or `ws://` address therefore fails instead of sending a password or token in cleartext before a redirect.

## Trusting the internal certificate

With `APISCOPE_TLS_ISSUER=internal`, export Caddy's root certificate once the stack is running:

```bash
docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt ./apiscope-root.crt
```

Import it into the browsers that open the dashboard, and start Node apps with it:

```bash
NODE_EXTRA_CA_CERTS=/path/to/apiscope-root.crt node server.js
```

Do not turn off certificate checks, for example with `NODE_TLS_REJECT_UNAUTHORIZED=0`. That lets anyone on the network path read the ingest token.

## Connecting an app

Point your apiscope adapter at the proxy with the matching token:

```
wss://<APISCOPE_DOMAIN>
```

as `APISCOPE_COLLECTOR_URL`, and the value of `APISCOPE_INGEST_TOKEN_WEB` as `APISCOPE_INGEST_TOKEN`. The adapter's `appName` must be `web`, matching the `tokens` entry in `apiscope.config.ts`. Adapters are off when `NODE_ENV=production`, so set `APISCOPE_ENABLED=true` there.

## Metrics

`https://<APISCOPE_DOMAIN>/metrics` accepts `Authorization: Bearer <APISCOPE_METRICS_TOKEN>`.

## Changing the proxy or the network

The proxy has the fixed address `172.30.46.10` in the `edge` network. The collector accepts forwarded client addresses from that address only. If `172.30.46.0/24` is already in use on the host, change `subnet`, `ip_range` and `ipv4_address` in `docker-compose.yml`, and `trustedProxies` in `apiscope.config.ts`, together.

## Tearing down

```bash
docker compose down
```

Add `-v` to also remove the ClickHouse data and the certificates.
