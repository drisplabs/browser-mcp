# Benchmarking tool speed

`npm run bench` measures how long each MCP tool takes as an agent sees it. It also shows where that time goes inside the server.

```bash
npm run bench                          # build, run every scenario, diff against bench/baseline.json
npm run bench -- --filter 'click|type' # only scenarios whose name matches the regex
npm run bench -- --iterations 20       # more samples (default 10, plus 2 warmup)
npm run bench:baseline                 # re-record bench/baseline.json
```

Every run writes `bench/results/<timestamp>.json` (gitignored), prints a table, and compares the run against the baseline.

## How it works

- `bench/run.mjs` spawns the built server (`dist/src/index.js`) over stdio, exactly as an MCP host does. It uses `DRISP_BROWSER_MODE=isolated` and `DRISP_BROWSER_HEADLESS=true`, and drives the server with the real MCP SDK client.
- The pages come from `bench/fixtures/`, served by `bench/fixture-server.mjs` on a local ephemeral port. They are static and deterministic, so no live site and no network variance are involved. `/api/delay?ms=N` gives SPA fixtures a slow API call, and `/api/poll?hold=N` holds a long-poll response open for up to 30 s.
- `bench/scenarios.mjs` declares what to time. Each scenario names a fixture, a reset policy (`each` re-navigates before every iteration, for tools that change page state), optional unmeasured setup steps, optional unmeasured `before` steps run ahead of every measured call, and the one call to measure. Eids are resolved at runtime with `find`; a step can capture any other value (such as a `page_id`) with a `match` regex. A scenario may cap `iterations` and `warmup` below the run's flags when each call waits out a timeout on purpose. Each scenario result records its effective `iterations` and `warmup`, plus `capped: true` when a declared cap applied; `meta.iterations`/`meta.warmup` are the run's flags and `meta.capped_scenarios` lists the capped ones. The run prints them as "Low-sample (declared caps)".
- The server records phase timings only when `DRISP_BROWSER_BENCH_TRACE=<file>` is set (`src/lib/bench-trace.ts`). Each tool call then appends one JSON line to that file. When the variable is unset the spans are pass-throughs and nothing is written.

## Reading the table

| Column           | Meaning                                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `rtt`            | Client round trip: what the agent waits for.                                                                                              |
| `server`         | Time inside the tool handler, from the trace. Regressions are judged on this.                                                             |
| `action`         | The CDP action itself: the click, key, `goto` or `goBack`.                                                                                |
| `stabilize`      | Waiting for the page to settle after the action: DOM quiet, no new request, and the action's requests done (`stabilizePage`).             |
| `observations`   | Reading DOM mutations that happened during the action window.                                                                             |
| `settle`         | The DOM-quiet wait before a standalone `snapshot` is compiled. Skipped after an action or navigation, which already stabilized.           |
| `snapshot`       | `SnapshotCompiler.compile`. The JSON results split it into `snapshot/dom`, `snapshot/ax`, `snapshot/interactivity` and `snapshot/layout`. |
| `state_response` | StateManager diffing, eids, layers and the rendered XML.                                                                                  |
| `render`         | Wrapping the result into an MCP response.                                                                                                 |
| `tool`           | Sum of the p50s of the tool's own top-level spans (see below), not counting `session`. The JSON results keep each span separately.        |
| `other`          | Server time not covered by any top-level span. If this grows, add a span.                                                                 |
| `other %`        | `other` as a share of `server` p50. Keep it under 10% for anything slower than a millisecond.                                             |
| `transport`      | `rtt - server`: JSON-RPC plus stdio.                                                                                                      |
| `chars`          | Median response text size.                                                                                                                |

Cold start (browser launch plus the first `navigate`) is reported separately and is not compared. The run prints its wall time at the end and records it as `meta.duration_s`.

### Tool-specific spans

Every tool call has a `session` span: context lookup plus the lazy browser launch, which is where cold start goes. Tools that do not go through the action/snapshot pipeline record their own steps:

| Tool                                         | Spans                                                                                                                                                                                                                                                     |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `screenshot`                                 | `cdp_session`, `element_box` (with `eid`), `capture` (the `Page.captureScreenshot` round trip, including Chrome's PNG/JPEG encode), `package` (server-side size check, near zero for inline results; plus the temp-file write for images of 2 MB or more) |
| `inspect_canvas`                             | `cdp_session`, `scroll`, `resolve`, `detect` (library detection script), `overlay`, `screenshot` (with nested `capture`/`package`), `cleanup`                                                                                                             |
| `read_page`                                  | `content` (`page.content()`), `parse` (JSDOM), `readability`, `response`, `cleanup`                                                                                                                                                                       |
| `find`                                       | `input`, `query` (QueryEngine), `eids`, `response`                                                                                                                                                                                                        |
| `get_element`                                | `input`, `lookup`, `response`                                                                                                                                                                                                                             |
| `get_form`                                   | `input`, `detect` (form detection and eids), `runtime_values` (CDP value reads), `response`                                                                                                                                                               |
| `get_field`                                  | `input`, `detect`, `response`                                                                                                                                                                                                                             |
| `list_network_calls`, `search_network_calls` | `input`, `query`, `response`                                                                                                                                                                                                                              |
| `list_pages`                                 | `sync`, `titles`, `response`                                                                                                                                                                                                                              |
| `close_page`                                 | `close`, `cleanup`, `response`                                                                                                                                                                                                                            |

Tools that take well under a millisecond (`find`, `get_element`, `get_field`, the network tools) can still show `other` at 10–40%. That is 0.01–0.08 ms of glue between spans plus the cost of the spans themselves, below what the trace can usefully split.

## Fixtures

| Fixture                             | What it exercises                                                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `simple.html`                       | Small landing page: links, buttons, article text.                                                                                           |
| `form.html`                         | Form with textboxes, a select and a submit button.                                                                                          |
| `heavy.html`                        | Over the 2000-node snapshot cap.                                                                                                            |
| `modal.html`                        | Opening a modal (layer detection).                                                                                                          |
| `spa.html`                          | Click → API call → delayed render.                                                                                                          |
| `iframe.html` + `iframe-inner.html` | Form controls and buttons inside a same-origin iframe.                                                                                      |
| `shadow.html`                       | Inputs and buttons inside nested open shadow roots.                                                                                         |
| `canvas.html`                       | A plain 2D canvas at a fixed position (x 16–616, y 48–448) for `inspect_canvas` and coordinate `drag`/`wheel`. Repeated calls stay bounded. |
| `longpoll.html`                     | A long-poll loop that always keeps one request open.                                                                                        |

### Long-polling: current behaviour

`navigate:simple->longpoll` starts the poll 200 ms after DOMContentLoaded. The network tracker counts it as an action request with no response headers yet, so the page never settles and `stabilize` runs to the 5 s navigation budget (about 5.0 s). `navigate:simple->longpoll-early` (`longpoll.html?early`) starts the same poll from an inline script, before DOMContentLoaded. The tracker is reset before the navigation, so the request is counted. It is a `fetch`, and the navigation policy keeps counting fetch, XHR and script requests until the 5 s budget (a page's first data request can legitimately take seconds), so this call also takes about 5.0 s. Only stream requests (`media`, `EventSource`) that started before DOMContentLoaded stop counting 1.5 s after it. Both scenarios record today's behaviour, not a target. Each is capped at 3 iterations and no warmup to keep the run short (every call already starts from a fresh navigation).

## Baseline and regressions

`bench/baseline.json` is committed. A scenario is flagged ⚠️ when its server p50 is slower than the baseline by more than `--min-delta-ms` (default 5) and `--min-pct` percent (default 5), **and** either by more than `--threshold` percent (default 20) or by more than `--abs-ms` (default 50). The floors keep sub-millisecond tools and the ~1–2% run-to-run jitter of multi-second scenarios from flagging. The absolute trigger catches regressions on slow tools: +100 ms on an 850 ms click is only +12%. Phases are checked the same way and listed next to the scenario, so the table says _what_ got slower.

A capped scenario is marked `low-sample (n=N)` in the comparison. If it crosses the thresholds it shows as 🔸 slower, not ⚠️, and does not count as a regression or trip `--fail-on-regression`: re-run it with `--filter` to confirm. The run exits 0 even when it finds regressions. Pass `--fail-on-regression` to exit 1, for use in a future CI gate. To compare two saved runs without re-running: `node bench/compare.mjs <new.json> [<old.json>]`.

Refresh the baseline (`npm run bench:baseline`) when a change makes things intentionally slower or faster, and when you move to a different machine. Timings are only comparable on the same hardware. The `meta` block of each result records the git sha, Node, Chrome, OS and CPU. Run on an idle machine, on AC power. `bench:baseline` refuses a filtered run, a run where any scenario had an errored iteration, a run with fewer than 10 iterations or 2 warmups, and a scenario sampled below the run's flags unless a cap declared in `scenarios.mjs` explains it (and all its samples are there).

## Adding a scenario

Add an entry to `bench/scenarios.mjs`, adding a fixture if you need one. Every registered tool has at least one scenario. Keep it that way when you add a tool. Keep names stable: the baseline is keyed by scenario name, and renaming a scenario shows it as 🆕 plus ❓ missing until the baseline is refreshed. `heavy.html` deliberately exceeds the snapshot's 2000-node cap, so only rows up to about 219 can be found.
