#!/usr/bin/env node
/**
 * Compare benchmark results against a baseline by p50.
 *
 * A scenario (or one of its phases) counts as regressed when it is slower by
 * more than `minDeltaMs` and `minPct` percent, AND either by more than
 * `threshold` percent or by more than `absMs`. The floors keep tiny calls (a
 * 2 ms find going to 3 ms) and run-to-run jitter on multi-second calls (~1-2%)
 * from flagging; the absolute trigger catches a +100 ms regression on an
 * 850 ms call, which is only +12%.
 *
 * Usage:
 *   node bench/compare.mjs <results.json> [baseline.json]
 *     [--threshold 20] [--min-delta-ms 5] [--abs-ms 50] [--min-pct 5]
 *     [--fail-on-regression]
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BASELINE = fileURLToPath(new URL('./baseline.json', import.meta.url));

function pct(now, base) {
  if (!base) return 0;
  return ((now - base) / base) * 100;
}

function isRegression(now, base, { threshold, minDeltaMs, absMs, minPct }) {
  if (base === undefined || now === undefined) return false;
  const delta = now - base;
  const p = pct(now, base);
  return delta > minDeltaMs && p > minPct && (p > threshold || delta > absMs);
}

/**
 * @param {object} current   results object written by run.mjs
 * @param {object} baseline  results object written by run.mjs --save-baseline
 * @param {{ threshold?: number, minDeltaMs?: number, absMs?: number, minPct?: number }} [opts]
 */
export function compareResults(current, baseline, opts = {}) {
  const o = {
    threshold: opts.threshold ?? 20,
    minDeltaMs: opts.minDeltaMs ?? 5,
    absMs: opts.absMs ?? 50,
    minPct: opts.minPct ?? 5,
  };
  const rows = [];

  for (const [name, cur] of Object.entries(current.scenarios)) {
    const base = baseline.scenarios?.[name];
    if (!base?.server || !cur.server) {
      rows.push({
        name,
        status: cur.server ? 'new' : 'failed',
        now: cur.server?.p50,
        lowSample: !!cur.capped,
        n: cur.n,
      });
      continue;
    }

    // Server-side time is the primary signal; client RTT adds stdio jitter.
    const now = cur.server.p50;
    const was = base.server.p50;
    const regressedPhases = Object.entries(cur.phases)
      .filter(([phase, s]) => isRegression(s.p50, base.phases?.[phase]?.p50, o))
      .map(([phase, s]) => ({
        phase,
        was: base.phases[phase].p50,
        now: s.p50,
        pct: pct(s.p50, base.phases[phase].p50),
      }));

    const regressed = isRegression(now, was, o);
    const improved = was - now > o.minDeltaMs && pct(now, was) < -o.threshold;
    // A scenario sampled under a declared cap (scenarios.mjs `iterations`/`warmup`)
    // has too few samples for its p50 to be trusted alone: it is reported as
    // 'noisy' rather than counted as a regression.
    const lowSample = !!(cur.capped || base.capped);
    rows.push({
      name,
      lowSample,
      n: cur.n,
      status: regressed ? (lowSample ? 'noisy' : 'regressed') : improved ? 'improved' : 'ok',
      was,
      now,
      pct: pct(now, was),
      regressedPhases,
    });
  }

  // A filtered run deliberately skips scenarios; only report gaps in full runs.
  if (!current.meta?.filter) {
    for (const name of Object.keys(baseline.scenarios ?? {})) {
      if (!current.scenarios[name]) rows.push({ name, status: 'missing' });
    }
  }

  return { rows, regressions: rows.filter((r) => r.status === 'regressed'), options: o };
}

const fmt = (n) => (n === undefined ? '—' : n.toFixed(1));
const ICON = {
  regressed: '⚠️',
  noisy: '🔸',
  improved: '✅',
  ok: '',
  new: '🆕',
  missing: '❓',
  failed: '❌',
};

function statusLabel(r) {
  const label = r.status === 'ok' ? '' : r.status === 'noisy' ? 'slower' : r.status;
  return r.lowSample ? `${label} low-sample (n=${r.n})`.trim() : label;
}

export function formatComparison({ rows, regressions, options }, baseline) {
  const lines = [];
  const meta = baseline.meta ?? {};
  lines.push(
    `### vs baseline (${meta.git_sha?.slice(0, 7) ?? '?'}, ${meta.created_at ?? '?'}) — ` +
      `flag if >${options.minDeltaMs} ms, >${options.minPct}%, and ` +
      `(>${options.threshold}% or >${options.absMs} ms); server p50`
  );
  lines.push('');
  lines.push('| Scenario | Baseline ms | Now ms | Δ % | | Regressed phases |');
  lines.push('|---|---:|---:|---:|---|---|');
  for (const r of rows) {
    const phases = (r.regressedPhases ?? [])
      .map((p) => `${p.phase} ${fmt(p.was)}→${fmt(p.now)} (+${p.pct.toFixed(0)}%)`)
      .join(', ');
    const delta = r.pct === undefined ? '—' : `${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(1)}`;
    lines.push(
      `| ${r.name} | ${fmt(r.was)} | ${fmt(r.now)} | ${delta} | ${ICON[r.status]} ${statusLabel(r)} | ${phases} |`
    );
  }
  lines.push('');
  const noisy = rows.filter((r) => r.status === 'noisy');
  if (noisy.length) {
    lines.push(
      `🔸 ${noisy.length} low-sample scenario(s) slower than the thresholds, not counted as ` +
        `regressions (re-run them with --filter to confirm): ${noisy.map((r) => r.name).join(', ')}`
    );
  }
  lines.push(
    regressions.length
      ? `⚠️  ${regressions.length} scenario(s) regressed: ${regressions.map((r) => r.name).join(', ')}`
      : 'No regressions.'
  );
  return lines.join('\n');
}

function parseCli(argv) {
  const positional = [];
  const opts = { threshold: 20, minDeltaMs: 5, absMs: 50, minPct: 5, failOnRegression: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--threshold') opts.threshold = Number(argv[++i]);
    else if (a === '--min-delta-ms') opts.minDeltaMs = Number(argv[++i]);
    else if (a === '--abs-ms') opts.absMs = Number(argv[++i]);
    else if (a === '--min-pct') opts.minPct = Number(argv[++i]);
    else if (a === '--fail-on-regression') opts.failOnRegression = true;
    else positional.push(a);
  }
  return { positional, opts };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positional, opts } = parseCli(process.argv.slice(2));
  if (!positional[0]) {
    console.error('Usage: node bench/compare.mjs <results.json> [baseline.json] [--threshold N]');
    process.exit(2);
  }
  const current = JSON.parse(readFileSync(positional[0], 'utf8'));
  const baseline = JSON.parse(readFileSync(positional[1] ?? DEFAULT_BASELINE, 'utf8'));
  const result = compareResults(current, baseline, opts);
  console.log(formatComparison(result, baseline));
  if (opts.failOnRegression && result.regressions.length) process.exit(1);
}
