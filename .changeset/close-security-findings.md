---
"apiscope": patch
"@apiscope/adapter-node": patch
"@apiscope/advisor": patch
"@apiscope/collector": patch
"@apiscope/core": patch
"@apiscope/dashboard": patch
"@apiscope/express": patch
"@apiscope/fastify": patch
"@apiscope/hono": patch
"@apiscope/load": patch
"@apiscope/mcp": patch
"@apiscope/nestjs": patch
"@apiscope/next": patch
"@apiscope/store-clickhouse": patch
---

Security release: closes the 56 findings of the December 2026 audit (29 medium, 27 low). The dashboard is redesigned: one live line per route, every request a stroke, states told apart by colour and shape. Self-hosted setups need configuration changes. Read the [0.2.2 release notes](https://github.com/marcelbaklouti/apiscope/blob/main/docs/releases/0.2.2.md) before you upgrade a shared collector.
