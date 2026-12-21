# @apiscope/dashboard

[![npm](https://img.shields.io/npm/v/@apiscope/dashboard.svg)](https://www.npmjs.com/package/@apiscope/dashboard) [![license](https://img.shields.io/npm/l/@apiscope/dashboard.svg)](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)

The apiscope dashboard: a live latency scope and five task areas to read, inspect, compare, load test and profile your API.

Part of [apiscope](https://github.com/marcelbaklouti/apiscope), a free, local tool to inspect, load test and budget JavaScript APIs.

> **Do you need this package?** No. The [`apiscope`](https://www.npmjs.com/package/apiscope) CLI serves it at http://127.0.0.1:4620. This package contains the built static files the collector serves.

![The Now area: a live latency scope on top, then a ranked list of problems found in your traffic, each with a fix](https://raw.githubusercontent.com/marcelbaklouti/apiscope/main/docs/screenshots/insights.png)

## Areas

| Key | Area | What you do there |
| --- | --- | --- |
| `1` | Now | Read what is wrong right now, ranked, with a fix for each problem |
| `2` | Requests | Inspect single requests with their queries and outbound calls, filter, replay, copy as cURL (bash and zsh, or PowerShell) or `fetch`, export HAR |
| `3` | Routes | Compare routes by latency, errors and N+1 counts; open one for its spread of durations |
| `4` | Load | Describe a load test as a sentence, copy it as config, read results against budgets |
| `5` | System | See what each route calls and where the CPU time goes |

`⌘K` (or `Ctrl K`) jumps anywhere, `j` and `k` move through lists.

## Reading it

- The scope across the top shows one mark per request: time from left to right, duration from bottom to top on a log scale, with the median and the 95th percentile drawn as lines. Click a mark to open the request.
- Status is shown by shape, not colour: a dot is a normal response, a ring a client error, a diamond a server error. The same shapes mark tables, sentences and the severity of each finding.
- Every area opens with a sentence built from the data, for example "Half took under 13 ms, one in twenty took longer than 415 ms".

![A request with its TypeError and stack trace, frames linking to the editor](https://raw.githubusercontent.com/marcelbaklouti/apiscope/main/docs/screenshots/inspector-error.png)

## Settings

Dark and light theme, the scope's phosphor glow, the editor for stack-trace links (VS Code, Cursor, WebStorm) and the resolved config. `prefers-reduced-motion` turns all motion off.

## License

[MIT](https://github.com/marcelbaklouti/apiscope/blob/main/LICENSE)
