# @apiscope/advisor

[![npm](https://img.shields.io/npm/v/@apiscope/advisor.svg)](https://www.npmjs.com/package/@apiscope/advisor) [![license](https://img.shields.io/npm/l/@apiscope/advisor.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

The rules behind the apiscope "Now" view: pure functions that read captured traffic and return a ranked list of problems, each with a fix for your framework.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** Usually not. The collector runs it for you: you read the results in the dashboard or through the MCP server, and `apiscope ci` can fail the build on them with `ci.failOnInsights`. Use it directly to analyze captured requests in your own tooling.

## Rules

| Rule | Finds |
| --- | --- |
| `error-hotspot` | Routes that fail more often than expected |
| `slow-route` | Routes whose latency stands out |
| `unstable-latency` | Routes that are usually fast but have a slow tail |
| `where-time-goes` | For a slow route, how its time splits across your code, the database and outbound calls |
| `n-plus-one` | The same query run in a loop inside one request |
| `slow-dependency` | Databases or services that slow down many requests |
| `sequential-outbound` | Independent outbound calls made one after another |
| `uncompressed-responses` | Text responses sent without gzip or brotli |
| `oversized-payload` | Responses much larger than they need to be |
| `missing-cache-headers` | Cacheable responses without cache headers |

Each finding has a severity, a plain-language title and impact, the requests it is based on, and a paste-ready fix for the framework that served the route. Rules stay silent until they have enough samples.

## Example

```ts
import { analyze, resolveAdvisorConfig } from '@apiscope/advisor'

const result = analyze({
  spans,
  childSpans,
  routeStats,
  apps,
  config: resolveAdvisorConfig({ rules: { 'missing-cache-headers': { enabled: false } } })
})

for (const finding of result.findings) console.log(finding.severity, finding.title)
```

The same settings can be set in `apiscope.config.ts` under `advisor`.

## Compatibility

ESM and CommonJS, with TypeScript types. Depends only on [`@apiscope/core`](https://www.npmjs.com/package/@apiscope/core).

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
