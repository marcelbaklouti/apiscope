# @apiscope/dashboard

[![npm](https://img.shields.io/npm/v/@apiscope/dashboard.svg)](https://www.npmjs.com/package/@apiscope/dashboard) [![license](https://img.shields.io/npm/l/@apiscope/dashboard.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

The apiscope dashboard: every route as a live line, every request as a stroke, and five areas to read, inspect, compare, load test and profile your API.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** No. The [`apiscope`](https://www.npmjs.com/package/apiscope) CLI serves it at http://127.0.0.1:4620. This package contains the built static files the collector serves.

![The Now area: one line per route, each stroke a request, failures pointing down in red, then the problems found in your traffic with a fix for each](https://raw.githubusercontent.com/marcelbaklouti/apiscope/main/docs/screenshots/insights.png)

## Areas

| Key | Area | What you do there |
| --- | --- | --- |
| `1` | Now | Read what is wrong right now, ranked, with a fix for each problem |
| `2` | Requests | Inspect single requests with their queries and outbound calls, filter, replay, copy as cURL (bash and zsh, or PowerShell) or `fetch`, export HAR |
| `3` | Routes | Compare routes by latency, errors and N+1 counts; open one for its spread of durations |
| `4` | Load tests | Describe a load test as a sentence, copy it as config, read results against budgets |
| `5` | System | See what each route calls and where the CPU time goes |

`⌘K` (or `Ctrl K`) jumps anywhere, `j` and `k` move through lists.

## Reading it

- The top shows the last minute, one line per route. Each stroke is a request: up means answered, taller means slower (log scale), down means it failed. Click a stroke to open the request.
- A single request is drawn the same way: a line from start to finish, database calls above it in blue, HTTP calls below it in hatched violet, and a mark at the end for how it was answered. Findings show this drawing next to their text.
- Each state has one colour and one shape everywhere: green dot for ok, yellow triangle for slow, yellow ring for a client error, red diamond for a server error.
- Every area opens with a sentence built from the data, for example "Half took under 13 ms, one in twenty took longer than 415 ms".

![A request with its TypeError and stack trace, frames linking to the editor](https://raw.githubusercontent.com/marcelbaklouti/apiscope/main/docs/screenshots/inspector-error.png)

## Settings

Dark and light theme, whether new requests light up, the editor for stack-trace links (VS Code, Cursor, WebStorm) and the resolved config. `prefers-reduced-motion` turns all motion off.

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
