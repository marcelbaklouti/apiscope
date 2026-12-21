import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import packageJson from '../package.json' with { type: 'json' }
import type { CollectorClient } from './client'

export const mcpServerVersion: string = packageJson.version

const serverInfo = { name: 'apiscope', version: mcpServerVersion }

const methodToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

const loadTargetSchema = z
  .object({
    method: z.string().regex(methodToken).max(64),
    path: z.string().startsWith('/').max(2048).refine((path) => !path.startsWith('//'), 'path must start with a single "/"'),
    headers: z.record(z.string().max(256), z.string().max(8192)).optional(),
    body: z.string().max(64 * 1024).optional(),
    weight: z.number().positive().max(1_000_000).optional(),
    label: z.string().min(1).max(200).optional(),
    expectStatus: z
      .array(z.union([z.number().int().min(100).max(599), z.enum(['1xx', '2xx', '3xx', '4xx', '5xx'])]))
      .min(1)
      .max(50)
      .optional()
  })
  .strict()

const loadModelSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('open'),
      phases: z
        .array(z.object({ durationMs: z.number().positive().max(600_000), rps: z.number().positive().max(10_000) }).strict())
        .min(1)
        .max(50)
    })
    .strict(),
  z
    .object({
      kind: z.literal('closed'),
      concurrency: z.number().int().positive().max(1000),
      durationMs: z.number().positive().max(600_000)
    })
    .strict()
])

const loadScenarioSchema = z
  .object({
    name: z.string().min(1).max(200),
    baseUrl: z.url({ protocol: /^https?$/ }),
    targets: z.array(loadTargetSchema).min(1).max(100),
    model: loadModelSchema,
    warmupMs: z.number().nonnegative().max(600_000).optional(),
    workers: z.number().int().positive().max(8).optional()
  })
  .strict()

const loadAssertionsSchema = z
  .object({
    p50MaxMs: z.number().nonnegative().optional(),
    p95MaxMs: z.number().nonnegative().optional(),
    p99MaxMs: z.number().nonnegative().optional(),
    errorRateMax: z.number().min(0).max(1).optional(),
    achievedRpsMin: z.number().nonnegative().optional(),
    droppedRequestsMax: z.number().int().nonnegative().optional(),
    targets: z
      .record(
        z.string().min(1).max(200),
        z
          .object({
            p50MaxMs: z.number().nonnegative().optional(),
            p95MaxMs: z.number().nonnegative().optional(),
            p99MaxMs: z.number().nonnegative().optional(),
            errorRateMax: z.number().min(0).max(1).optional()
          })
          .strict()
      )
      .optional()
  })
  .strict()

function jsonResult(result: unknown): { content: [{ type: 'text'; text: string }] } {
  return { content: [{ type: 'text', text: JSON.stringify(result) }] }
}

export function createMcpServer(client: CollectorClient): McpServer {
  const server = new McpServer(serverInfo)

  server.registerTool(
    'list_routes',
    {
      description: "List apiscope's route registry across connected apps",
      inputSchema: {}
    },
    async () => jsonResult(await client.listRoutes())
  )

  server.registerTool(
    'query_spans',
    {
      description: 'Query recent request spans, optionally filtered to a load run',
      inputSchema: {
        limit: z.number().int().positive().optional(),
        loadRunId: z.string().optional()
      }
    },
    async ({ limit, loadRunId }) =>
      jsonResult(
        await client.querySpans({
          ...(limit === undefined ? {} : { limit }),
          ...(loadRunId === undefined ? {} : { loadRunId })
        })
      )
  )

  server.registerTool(
    'get_span_detail',
    {
      description: 'Get a single request span with its child spans, n+1 summary, and timings',
      inputSchema: {
        id: z.string()
      }
    },
    async ({ id }) => jsonResult(await client.getSpan(id))
  )

  server.registerTool(
    'run_load_scenario',
    {
      description:
        'Start a load run against a localhost target (or a host allowed in apiscope.config.ts) and return its run id without waiting for the result',
      inputSchema: {
        scenario: loadScenarioSchema,
        assertions: loadAssertionsSchema.optional()
      }
    },
    async ({ scenario, assertions }) =>
      jsonResult(await client.startLoadRun({ scenario, ...(assertions === undefined ? {} : { assertions }) }))
  )

  server.registerTool(
    'get_run_result',
    {
      description: 'Get a load run summary and result by run id',
      inputSchema: {
        runId: z.string()
      }
    },
    async ({ runId }) => jsonResult(await client.getRun(runId))
  )

  server.registerTool(
    'generate_scenario',
    {
      description: 'Generate a load scenario derived from recently observed traffic',
      inputSchema: {
        baseUrl: z.string(),
        windowMs: z.number().int().positive().optional(),
        shape: z.enum(['steady', 'ramp']).optional()
      }
    },
    async ({ baseUrl, windowMs, shape }) =>
      jsonResult(
        await client.generateScenario({
          baseUrl,
          ...(windowMs === undefined ? {} : { windowMs }),
          ...(shape === undefined ? {} : { shape })
        })
      )
  )

  server.registerTool(
    'search_spans',
    {
      description:
        'Search captured request spans newest first. Filter by method, exact route pattern, status (e.g. 404 or 5xx), minimum duration, app name, a path substring, errors only, or a start time upper bound for paging',
      inputSchema: {
        limit: z.number().int().positive().max(1000).optional(),
        method: z.string().max(64).optional(),
        route: z.string().max(2048).optional(),
        status: z.string().regex(/^([1-5]xx|[1-5]\d\d)$/).optional(),
        minDurationMs: z.number().nonnegative().optional(),
        app: z.string().max(256).optional(),
        pathContains: z.string().max(2048).optional(),
        errorsOnly: z.boolean().optional(),
        before: z.number().nonnegative().optional(),
        loadRunId: z.string().max(256).optional()
      }
    },
    async (params) => {
      const definedParams = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined))
      return jsonResult(await client.searchSpans(definedParams))
    }
  )

  server.registerTool(
    'get_insights',
    {
      description:
        "Get apiscope's advisor findings: slow routes, error hotspots, n+1 queries, uncompressed or uncached responses and similar, each with evidence and a framework-specific fix",
      inputSchema: {}
    },
    async () => jsonResult(await client.getInsights())
  )

  server.registerTool(
    'get_route_stats',
    {
      description: 'Get per-route request counts, error counts and p50/p95/p99 latency in milliseconds',
      inputSchema: {}
    },
    async () => jsonResult(await client.getRouteStats())
  )

  server.registerTool(
    'get_dependencies',
    {
      description: 'Get the dependency graph of outbound calls (HTTP and database) made by each route, with call counts and latency',
      inputSchema: {}
    },
    async () => jsonResult(await client.getDependencies())
  )

  server.registerTool(
    'replay_span',
    {
      description:
        'Send a captured request again to the app at baseUrl (localhost or a host allowed in apiscope.config.ts) and return status, headers, body and duration. Redacted headers such as authorization are not resent',
      inputSchema: {
        id: z.string().min(1).max(256),
        baseUrl: z.url({ protocol: /^https?$/ })
      }
    },
    async ({ id, baseUrl }) => jsonResult(await client.replaySpan(id, baseUrl))
  )

  return server
}
