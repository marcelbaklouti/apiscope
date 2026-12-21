# @apiscope/mcp

[![npm](https://img.shields.io/npm/v/@apiscope/mcp.svg)](https://www.npmjs.com/package/@apiscope/mcp) [![license](https://img.shields.io/npm/l/@apiscope/mcp.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

An MCP server that lets coding agents such as Claude Code or Cursor work with your API's real traffic: search captured requests, read insights and route stats, look at dependencies, replay a request and run bounded load tests.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** Usually not. Start the server with `apiscope mcp` from the [`apiscope`](https://www.npmjs.com/package/apiscope) CLI. Use the package directly to embed the server in your own tooling.

## Set up

Keep `npx apiscope dev` running, then add apiscope to your agent's MCP configuration:

```json
{
  "mcpServers": {
    "apiscope": {
      "command": "npx",
      "args": ["apiscope", "mcp"]
    }
  }
}
```

For clients that connect over HTTP instead of stdio:

```bash
npx apiscope mcp --http --port 7000
```

The HTTP server listens on `127.0.0.1` and checks `Host` and `Origin`, so other websites can't talk to it. Set `APISCOPE_MCP_TOKEN` to also require an `Authorization: Bearer <token>` header on every request.

The server finds the collector from `--collector <url>`, then `APISCOPE_COLLECTOR_URL`, then the host and port in `apiscope.config.ts` (`http://127.0.0.1:4620` by default).

## Tools

| Tool | What the agent can do |
| --- | --- |
| `search_spans` | Search captured requests by method, route, status (`404`, `5xx`), minimum duration, app, path text or errors only |
| `query_spans` | Read the most recent requests, optionally from one load run |
| `get_span_detail` | Open one request with its database queries, outbound calls, N+1 summary and timings |
| `replay_span` | Send a captured request to your app again and read status, headers, body and duration. Redacted headers such as `authorization` are not resent |
| `get_insights` | Read the ranked findings (slow routes, error hotspots, N+1 queries, uncompressed or uncached responses) with evidence and a fix |
| `get_route_stats` | Read request counts, errors and p50, p95 and p99 latency per route |
| `list_routes` | List the routes your apps define |
| `get_dependencies` | See which databases and services each route calls, how often and how fast |
| `generate_scenario` | Build a load scenario from recent traffic |
| `run_load_scenario` | Start a load test and get its run id |
| `get_run_result` | Read a load run's summary and result |

Load tests and replays only reach localhost, unless you allow other hosts in `apiscope.config.ts`. All tool inputs are validated strictly.

## Embed the server

```ts
import { createCollectorClient, createMcpServer, startStdioServer } from '@apiscope/mcp'
```

`createCollectorClient` talks to the collector's HTTP API. `startStdioServer(client)` and `startHttpServer(client, options)` run the server over stdio or streamable HTTP; `createMcpServer(client)` returns the server with all tools registered if you want to connect your own transport.

| `startHttpServer` option | Meaning |
| --- | --- |
| `port` | Port to listen on, `0` picks a free one |
| `host` | Address to listen on, `127.0.0.1` by default. Any address beyond loopback needs a `token` |
| `token` | Bearer token that every request must send |
| `allowedHosts` | Host names accepted in the `Host` header, in addition to the loopback names on a loopback bind |

## Compatibility

Node.js 24 or later. Works with any MCP client that supports stdio or streamable HTTP.

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
