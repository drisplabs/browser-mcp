#!/usr/bin/env node
/**
 * MCP tool speed benchmark.
 *
 * Spawns the built server (dist/src/index.js) over stdio with an isolated,
 * headless Chrome, drives it with a real MCP client against local fixture
 * pages, and reports per-tool latency:
 *
 *   rtt        client round trip (what an agent waits for)
 *   server     time inside the tool handler (from the bench trace)
 *   transport  rtt - server (JSON-RPC + stdio)
 *   phases     server time split into action / stabilize / observations /
 *              settle / snapshot (+ dom, ax, interactivity, layout) /
 *              state_response / render / other
 *
 * Usage: npm run bench -- [--iterations 10] [--warmup 2] [--filter <regex>]
 *        [--save-baseline] [--threshold 20] [--min-delta-ms 5] [--abs-ms 50]
 *        [--min-pct 5]
 *        [--fail-on-regression] [--out <file>]
 *
 * See docs/benchmarking.md.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, tmpdir, arch } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { startFixtureServer } from './fixture-server.mjs';
import { scenarios as allScenarios } from './scenarios.mjs';
import { compareResults, formatComparison, DEFAULT_BASELINE } from './compare.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER_ENTRY = join(ROOT, 'dist/src/index.js');
const RESULTS_DIR = join(ROOT, 'bench/results');
const CALL_TIMEOUT_MS = 60_000;

/** Top-level phases, in display order. Anything else lands in `other`. */
const PHASES = [
  'action',
  'stabilize',
  'observations',
  'settle',
  'snapshot',
  'state_response',
  'render',
];

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    iterations: 10,
    warmup: 2,
    filter: undefined,
    saveBaseline: false,
    threshold: 20,
    minDeltaMs: 5,
    absMs: 50,
    minPct: 5,
    failOnRegression: false,
    out: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    if (a === '--iterations') opts.iterations = Number(next());
    else if (a === '--warmup') opts.warmup = Number(next());
    else if (a === '--filter') opts.filter = new RegExp(next());
    else if (a === '--save-baseline') opts.saveBaseline = true;
    else if (a === '--threshold') opts.threshold = Number(next());
    else if (a === '--min-delta-ms') opts.minDeltaMs = Number(next());
    else if (a === '--abs-ms') opts.absMs = Number(next());
    else if (a === '--min-pct') opts.minPct = Number(next());
    else if (a === '--fail-on-regression') opts.failOnRegression = true;
    else if (a === '--out') opts.out = next();
    else if (a === '--help' || a === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  if (!(opts.iterations >= 1)) throw new Error('--iterations must be >= 1');
  if (!(opts.warmup >= 0)) throw new Error('--warmup must be >= 0');
  return opts;
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

function quantile(sorted, q) {
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

const r2 = (n) => Math.round(n * 100) / 100;

function stats(values) {
  if (values.length === 0) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const variance = s.reduce((a, b) => a + (b - mean) ** 2, 0) / s.length;
  return {
    min: r2(s[0]),
    p50: r2(quantile(s, 0.5)),
    p95: r2(quantile(s, 0.95)),
    max: r2(s[s.length - 1]),
    mean: r2(mean),
    stddev: r2(Math.sqrt(variance)),
  };
}

// ---------------------------------------------------------------------------
// MCP client + trace reader
// ---------------------------------------------------------------------------

class BenchClient {
  constructor(traceFile) {
    this.traceFile = traceFile;
    this.traceOffset = 0;
    this.stderrTail = [];
  }

  async connect() {
    const env = {
      ...process.env,
      DRISP_BROWSER_MODE: 'isolated',
      DRISP_BROWSER_HEADLESS: 'true',
      DRISP_BROWSER_BENCH_TRACE: this.traceFile,
    };
    // An explicit CDP endpoint would override isolated mode.
    delete env.DRISP_BROWSER_CDP_URL;
    delete env.AWI_CDP_URL;

    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_ENTRY],
      cwd: ROOT,
      env,
      stderr: 'pipe',
    });
    this.transport.stderr?.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (!line) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    });

    this.client = new Client({ name: 'drisp-browser-bench', version: '1.0.0' });
    await this.client.connect(this.transport);
  }

  /** Read trace records appended since the last call. */
  readNewTraces() {
    if (!existsSync(this.traceFile)) return [];
    const buf = readFileSync(this.traceFile);
    const chunk = buf.subarray(this.traceOffset).toString('utf8');
    this.traceOffset = buf.length;
    return chunk
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  async call(tool, args) {
    this.readNewTraces(); // discard anything stray
    const t0 = performance.now();
    const res = await this.client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: CALL_TIMEOUT_MS,
    });
    const rtt = performance.now() - t0;

    // stdio calls are sequential, so exactly one trace belongs to this call.
    const traces = this.readNewTraces().filter((t) => t.tool === tool);
    const text = (res.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('');
    return { rtt, trace: traces.at(-1), text, isError: !!res.isError };
  }

  async close() {
    await this.client?.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Scenario execution
// ---------------------------------------------------------------------------

function substitute(value, vars, baseUrl) {
  if (typeof value === 'string') {
    if (value.startsWith('$url:')) return `${baseUrl}/${value.slice(5)}`;
    if (value.startsWith('$')) {
      const v = vars[value.slice(1)];
      if (v === undefined) throw new Error(`Unresolved placeholder ${value}`);
      return v;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars, baseUrl));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, substitute(v, vars, baseUrl)])
    );
  }
  return value;
}

function firstEid(text) {
  return /\beid="([^"]+)"/.exec(text)?.[1];
}

async function checkedCall(client, tool, args, what) {
  const res = await client.call(tool, args);
  if (res.isError) throw new Error(`${what}: ${tool} failed: ${res.text.slice(0, 300)}`);
  return res;
}

/** Navigate to the scenario fixture and run its setup steps. Returns captured vars. */
async function prepare(client, scenario, baseUrl) {
  const vars = {};
  await checkedCall(client, 'navigate', { url: `${baseUrl}/${scenario.fixture}` }, 'reset');
  await runSteps(client, scenario, scenario.setup, vars, baseUrl, 'setup');
  return vars;
}

/**
 * Run unmeasured steps. A step with `as` stores a value from its response:
 * the first capture group of `match` (a regex string), or by default the
 * first eid.
 */
async function runSteps(client, scenario, steps, vars, baseUrl, what) {
  for (const step of steps ?? []) {
    const res = await checkedCall(
      client,
      step.tool,
      substitute(step.args, vars, baseUrl),
      `${what} of ${scenario.name}`
    );
    if (step.as) {
      const value = step.match ? new RegExp(step.match).exec(res.text)?.[1] : firstEid(res.text);
      if (!value) {
        throw new Error(
          `${what} of ${scenario.name}: nothing to capture as $${step.as} in ${step.tool} ` +
            `response: ${res.text.slice(0, 300)}`
        );
      }
      vars[step.as] = value;
    }
  }
}

function splitPhases(trace) {
  const phases = {};
  let accounted = 0;
  for (const [key, ms] of Object.entries(trace.spans)) {
    phases[key] = ms;
    if (!key.includes('/')) accounted += ms;
  }
  phases.other = Math.max(0, trace.total_ms - accounted);
  return phases;
}

/**
 * Iterations and warmup for one scenario. A scenario may declare lower caps
 * (e.g. one that waits out a timeout on every call); `capped` says a declared
 * cap, not the run's flags, set the sample size.
 */
function effectiveSampling(scenario, opts) {
  const iterations = Math.min(opts.iterations, scenario.iterations ?? Infinity);
  const warmup = Math.min(opts.warmup, scenario.warmup ?? Infinity);
  return {
    iterations,
    warmup,
    capped: iterations < opts.iterations || warmup < opts.warmup,
  };
}

/** Human-readable sample size of a capped scenario result, e.g. "3+0". */
const samplingLabel = (s) => `${s.iterations} iterations + ${s.warmup} warmup`;

async function runScenario(client, scenario, baseUrl, opts) {
  const samples = [];
  const errors = [];
  let vars = {};
  const { iterations, warmup, capped } = effectiveSampling(scenario, opts);
  const total = warmup + iterations;

  for (let i = 0; i < total; i++) {
    if (scenario.reset === 'each' || i === 0) {
      vars = await prepare(client, scenario, baseUrl);
    }
    await runSteps(client, scenario, scenario.before, vars, baseUrl, 'before step');
    const args = substitute(scenario.measure.args, vars, baseUrl);
    const res = await client.call(scenario.measure.tool, args);
    if (i < warmup) continue;

    if (res.isError) {
      errors.push(res.text.slice(0, 300));
      continue;
    }
    if (!res.trace) {
      errors.push('no bench trace recorded (is dist/ stale? run npm run build)');
      continue;
    }
    samples.push({
      rtt: res.rtt,
      server: res.trace.total_ms,
      phases: splitPhases(res.trace),
      chars: res.text.length,
    });
  }

  const phaseNames = [...new Set(samples.flatMap((s) => Object.keys(s.phases)))];
  return {
    tool: scenario.measure.tool,
    fixture: scenario.fixture,
    reset: scenario.reset,
    iterations,
    warmup,
    ...(capped && { capped: true }),
    n: samples.length,
    errors: errors.length,
    first_error: errors[0],
    rtt: stats(samples.map((s) => s.rtt)),
    server: stats(samples.map((s) => s.server)),
    transport: stats(samples.map((s) => s.rtt - s.server)),
    phases: Object.fromEntries(
      phaseNames.map((p) => [p, stats(samples.map((s) => s.phases[p] ?? 0))])
    ),
    response_chars: stats(samples.map((s) => s.chars))?.p50,
  };
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function gitInfo() {
  try {
    const sha = execSync('git rev-parse HEAD', { cwd: ROOT }).toString().trim();
    const dirty =
      execSync('git status --porcelain --untracked-files=no', { cwd: ROOT }).toString().trim()
        .length > 0;
    return { git_sha: sha, git_dirty: dirty };
  } catch {
    return { git_sha: undefined, git_dirty: undefined };
  }
}

function chromeVersion(userAgent) {
  return /Chrome\/([\d.]+)/.exec(userAgent ?? '')?.[1];
}

const f = (n) => (n === undefined ? '—' : n.toFixed(1));

/** Top-level spans every tool call has; never counted as tool-specific. */
const NON_TOOL_SPANS = new Set(['other', 'session']);

/** Sum of the p50s of top-level spans that are not a shared phase (or undefined if none). */
function toolPhaseP50(s) {
  const own = Object.entries(s.phases).filter(
    ([k]) => !k.includes('/') && !NON_TOOL_SPANS.has(k) && !PHASES.includes(k)
  );
  return own.length ? own.reduce((sum, [, st]) => sum + st.p50, 0) : undefined;
}

function formatTable(results) {
  const lines = [];
  const cs = results.cold_start;
  lines.push(
    `Cold start (browser launch + first navigate): rtt ${f(cs.rtt_ms)} ms, server ${f(cs.server_ms)} ms`
  );
  lines.push('');
  lines.push(
    `| Scenario | n | rtt p50 | server p50 | server p95 | ${PHASES.join(' | ')} | tool | other | other % | transport | chars |`
  );
  lines.push(
    `|---|---:|---:|---:|---:|${PHASES.map(() => '---:|').join('')}---:|---:|---:|---:|---:|`
  );
  for (const [name, s] of Object.entries(results.scenarios)) {
    const err = s.errors ? ` (${s.errors} err)` : '';
    const other = s.phases.other?.p50;
    const otherPct =
      other === undefined || !s.server?.p50 ? '—' : `${((other / s.server.p50) * 100).toFixed(0)}%`;
    lines.push(
      `| ${name} | ${s.n}${err} | ${f(s.rtt?.p50)} | ${f(s.server?.p50)} | ${f(s.server?.p95)} | ` +
        PHASES.map((p) => f(s.phases[p]?.p50)).join(' | ') +
        ` | ${f(toolPhaseP50(s))} | ${f(other)} | ${otherPct} | ${f(s.transport?.p50)} | ${s.response_chars ?? '—'} |`
    );
  }
  lines.push('');
  lines.push(
    'All times in ms (p50 unless noted). Phases are server-side; `tool` sums the p50s of ' +
      'tool-specific top-level spans (e.g. capture, readability); see docs/benchmarking.md.'
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!existsSync(SERVER_ENTRY)) {
    throw new Error(`${SERVER_ENTRY} not found. Run \`npm run build\` first.`);
  }

  const scenarios = opts.filter
    ? allScenarios.filter((s) => opts.filter.test(s.name))
    : allScenarios;
  if (scenarios.length === 0) throw new Error(`No scenarios match ${opts.filter}`);

  const runStart = performance.now();
  const traceDir = mkdtempSync(join(tmpdir(), 'drisp-bench-'));
  const fixtures = await startFixtureServer();
  const client = new BenchClient(join(traceDir, 'trace.jsonl'));

  let results;
  try {
    await client.connect();

    // Cold start: the first browser tool call launches Chrome.
    const cold = await checkedCall(
      client,
      'navigate',
      { url: `${fixtures.baseUrl}/simple.html` },
      'cold start'
    );
    if (!cold.trace) {
      throw new Error('Server wrote no bench trace. Is dist/ stale? Run `npm run build`.');
    }

    const scenarioResults = {};
    for (const scenario of scenarios) {
      process.stderr.write(`  ${scenario.name} ... `);
      const t0 = performance.now();
      try {
        scenarioResults[scenario.name] = await runScenario(
          client,
          scenario,
          fixtures.baseUrl,
          opts
        );
        const s = scenarioResults[scenario.name];
        process.stderr.write(
          `p50 ${f(s.server?.p50)} ms (${((performance.now() - t0) / 1000).toFixed(1)}s)` +
            (s.capped ? ` [capped: ${samplingLabel(s)}]` : '') +
            (s.errors ? `, ${s.errors} errors: ${s.first_error}` : '') +
            '\n'
        );
      } catch (err) {
        process.stderr.write(`FAILED: ${err.message}\n`);
        const { iterations, warmup, capped } = effectiveSampling(scenario, opts);
        scenarioResults[scenario.name] = {
          tool: scenario.measure.tool,
          fixture: scenario.fixture,
          reset: scenario.reset,
          iterations,
          warmup,
          ...(capped && { capped: true }),
          n: 0,
          errors: 1,
          first_error: err.message,
          phases: {},
        };
      }
    }

    const cpu = cpus()[0];
    results = {
      meta: {
        created_at: new Date().toISOString(),
        ...gitInfo(),
        package_version: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version,
        node: process.version,
        chrome: chromeVersion(fixtures.userAgent()),
        os: `${platform()} ${release()} ${arch()}`,
        cpu: cpu ? `${cpu.model} x${cpus().length}` : undefined,
        // The run's flags. A scenario that declares lower caps records its
        // effective `iterations`/`warmup` (and `capped: true`) in its own result.
        iterations: opts.iterations,
        warmup: opts.warmup,
        capped_scenarios: Object.entries(scenarioResults)
          .filter(([, s]) => s.capped)
          .map(([name]) => name),
        filter: opts.filter?.source,
        duration_s: Math.round((performance.now() - runStart) / 1000),
      },
      cold_start: { rtt_ms: r2(cold.rtt), server_ms: cold.trace.total_ms, spans: cold.trace.spans },
      scenarios: scenarioResults,
    };
  } catch (err) {
    if (client.stderrTail.length) {
      console.error('--- server stderr (tail) ---\n' + client.stderrTail.join('\n'));
    }
    throw err;
  } finally {
    await client.close();
    await fixtures.close();
    rmSync(traceDir, { recursive: true, force: true });
  }

  mkdirSync(RESULTS_DIR, { recursive: true });
  const outFile =
    opts.out ?? join(RESULTS_DIR, `${results.meta.created_at.replace(/[:.]/g, '-')}.json`);
  writeFileSync(outFile, JSON.stringify(results, null, 2) + '\n');

  console.log('\n' + formatTable(results) + '\n');
  const capped = Object.entries(results.scenarios).filter(([, s]) => s.capped);
  if (capped.length) {
    console.log(
      `Low-sample (declared caps): ${capped.map(([name, s]) => `${name} (${samplingLabel(s)})`).join(', ')}`
    );
  }
  console.log(`Run took ${results.meta.duration_s} s. Results: ${outFile}`);

  // A scenario with any errored iteration counts as failed: its percentiles come
  // from a biased subset, so it must not pass or become the baseline.
  const failed = Object.values(results.scenarios).filter((s) => s.n === 0 || s.errors > 0).length;

  if (opts.saveBaseline) {
    if (opts.filter) throw new Error('Refusing to save a filtered run as the baseline.');
    if (failed) throw new Error(`Refusing to save a baseline with ${failed} failed scenario(s).`);
    if (opts.iterations < 10 || opts.warmup < 2) {
      throw new Error(
        `Refusing to save a baseline with --iterations ${opts.iterations} --warmup ${opts.warmup}; use at least 10 and 2.`
      );
    }
    // Only a cap declared in scenarios.mjs may lower a scenario below the run's
    // sample size, and every sample it asked for must be there.
    const byName = new Map(scenarios.map((s) => [s.name, s]));
    const undersampled = Object.entries(results.scenarios).filter(([name, s]) => {
      const expected = effectiveSampling(byName.get(name), opts);
      return (
        s.iterations !== expected.iterations || s.warmup !== expected.warmup || s.n < s.iterations
      );
    });
    if (undersampled.length) {
      throw new Error(
        `Refusing to save a baseline with undersampled scenario(s): ${undersampled.map(([n]) => n).join(', ')}.`
      );
    }
    writeFileSync(DEFAULT_BASELINE, JSON.stringify(results, null, 2) + '\n');
    console.log(`Baseline saved: ${DEFAULT_BASELINE}`);
    return 0;
  }

  let exitCode = failed ? 1 : 0;
  if (existsSync(DEFAULT_BASELINE)) {
    const baseline = JSON.parse(readFileSync(DEFAULT_BASELINE, 'utf8'));
    const cmp = compareResults(results, baseline, opts);
    console.log('\n' + formatComparison(cmp, baseline));
    if (opts.failOnRegression && cmp.regressions.length) exitCode = 1;
  } else {
    console.log('\nNo baseline yet. Create one with `npm run bench:baseline`.');
  }
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`bench failed: ${err.message}`);
    process.exit(1);
  }
);
