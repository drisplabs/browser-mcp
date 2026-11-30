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
- The pages come from `bench/fixtures/`, served by `bench/fixture-server.mjs` on a local ephemeral port. They are static and deterministic, so no live site and no network variance are involved. `/api/delay?ms=N` gives SPA fixtures a slow API call.
- `bench/scenarios.mjs` declares what to time. Each scenario names a fixture, a reset policy (`each` re-navigates before every iteration, for tools that change page state), optional unmeasured setup steps, and the one call to measure. Eids are resolved at runtime with `find`.
- The server records phase timings only when `DRISP_BROWSER_BENCH_TRACE=<file>` is set (`src/lib/bench-trace.ts`). Each tool call then appends one JSON line to that file. When the variable is unset the spans are pass-throughs and nothing is written.

## Reading the table

| Column           | Meaning                                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `rtt`            | Client round trip: what the agent waits for.                                                                                              |
| `server`         | Time inside the tool handler, from the trace. Regressions are judged on this.                                                             |
| `action`         | The CDP action itself: the click, key, `goto` or `goBack`.                                                                                |
| `stabilize`      | Waiting for the page to settle after the action (DOM quiet, then network idle).                                                           |
| `observations`   | Reading DOM mutations that happened during the action window.                                                                             |
| `settle`         | The short DOM-quiet wait just before a snapshot is compiled (`captureWithStabilization`).                                                 |
| `snapshot`       | `SnapshotCompiler.compile`. The JSON results split it into `snapshot/dom`, `snapshot/ax`, `snapshot/interactivity` and `snapshot/layout`. |
| `state_response` | StateManager diffing, eids, layers and the rendered XML.                                                                                  |
| `render`         | Wrapping the result into an MCP response.                                                                                                 |
| `other`          | Server time not covered by a span above. If this grows, add a span.                                                                       |
| `transport`      | `rtt - server`: JSON-RPC plus stdio.                                                                                                      |
| `chars`          | Median response text size.                                                                                                                |

Cold start (browser launch plus the first `navigate`) is reported separately and is not compared.

## Baseline and regressions

`bench/baseline.json` is committed. A scenario is flagged ⚠️ when its server p50 is slower than the baseline by more than `--min-delta-ms` (default 5) and `--min-pct` percent (default 5), **and** either by more than `--threshold` percent (default 20) or by more than `--abs-ms` (default 50). The floors keep sub-millisecond tools and the ~1–2% run-to-run jitter of multi-second scenarios from flagging. The absolute trigger catches regressions on slow tools: +100 ms on an 850 ms click is only +12%. Phases are checked the same way and listed next to the scenario, so the table says _what_ got slower.

The run exits 0 even when it finds regressions. Pass `--fail-on-regression` to exit 1, for use in a future CI gate. To compare two saved runs without re-running: `node bench/compare.mjs <new.json> [<old.json>]`.

Refresh the baseline (`npm run bench:baseline`) when a change makes things intentionally slower or faster, and when you move to a different machine. Timings are only comparable on the same hardware. The `meta` block of each result records the git sha, Node, Chrome, OS and CPU. Run on an idle machine, on AC power. `bench:baseline` refuses a filtered run, a run where any scenario had an errored iteration, and a run with fewer than 10 iterations or 2 warmups.

## Adding a scenario

Add an entry to `bench/scenarios.mjs`, adding a fixture if you need one. Keep names stable: the baseline is keyed by scenario name, and renaming a scenario shows it as 🆕 plus ❓ missing until the baseline is refreshed. `heavy.html` deliberately exceeds the snapshot's 2000-node cap, so only rows up to about 219 can be found.
