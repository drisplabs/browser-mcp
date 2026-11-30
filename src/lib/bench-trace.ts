/**
 * Bench Trace
 *
 * Opt-in, per-tool-call phase timing for the benchmark harness (`bench/`).
 *
 * Enabled only when `DRISP_BROWSER_BENCH_TRACE` is set to a file path. Each
 * tool call then appends one JSON line to that file:
 *
 *   {"tool":"click","ok":true,"total_ms":123.4,"spans":{"action":3.1,"stabilize":80.2,...}}
 *
 * Nested spans are keyed by path (`snapshot/dom`). Repeated spans with the same
 * path within one call are summed. When disabled, `span()` / `spanSync()` just
 * call through — the only cost is a boolean check.
 *
 * Never writes to stdout: stdout carries the MCP stdio protocol.
 *
 * @module lib/bench-trace
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

/** One finished tool-call trace, as written to the trace file. */
export interface BenchTraceRecord {
  tool: string;
  ok: boolean;
  total_ms: number;
  spans: Record<string, number>;
}

interface Trace {
  tool: string;
  start: number;
  spans: Map<string, number>;
}

interface TraceScope {
  trace: Trace;
  /** Path of the enclosing span ('' at the tool-call root). */
  path: string;
}

const storage = new AsyncLocalStorage<TraceScope>();

/** Empty string counts as unset. */
function normalizeTraceFile(file: string | undefined): string | undefined {
  return file === undefined || file === '' ? undefined : file;
}

let traceFile = normalizeTraceFile(process.env.DRISP_BROWSER_BENCH_TRACE);

/**
 * Override the trace file (tests only). Pass undefined to disable tracing.
 */
export function configureBenchTrace(file: string | undefined): void {
  traceFile = normalizeTraceFile(file);
}

/** Whether bench tracing is enabled. */
export function isBenchTraceEnabled(): boolean {
  return traceFile !== undefined;
}

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function record(scope: TraceScope, name: string, ms: number): void {
  const key = scope.path ? `${scope.path}/${name}` : name;
  scope.trace.spans.set(key, (scope.trace.spans.get(key) ?? 0) + ms);
}

function childScope(scope: TraceScope, name: string): TraceScope {
  return { trace: scope.trace, path: scope.path ? `${scope.path}/${name}` : name };
}

/**
 * Run a whole tool call inside a trace. Writes one record when it settles.
 * `isOk` classifies a resolved result (e.g. an MCP `isError` result) as a failure.
 */
export async function traceToolCall<T>(
  tool: string,
  fn: () => Promise<T>,
  isOk: (result: T) => boolean = () => true
): Promise<T> {
  const file = traceFile;
  if (file === undefined) return fn();

  const trace: Trace = { tool, start: performance.now(), spans: new Map() };
  let ok = false;
  try {
    const result = await storage.run({ trace, path: '' }, fn);
    ok = isOk(result);
    return result;
  } finally {
    const rec: BenchTraceRecord = {
      tool,
      ok,
      total_ms: round(performance.now() - trace.start),
      spans: Object.fromEntries([...trace.spans].map(([k, v]) => [k, round(v)])),
    };
    try {
      appendFileSync(file, JSON.stringify(rec) + '\n');
    } catch {
      // Tracing must never break a tool call.
    }
  }
}

/**
 * Time an async phase of the current tool call.
 */
export async function span<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (traceFile === undefined) return fn();
  const scope = storage.getStore();
  if (!scope) return fn();

  const start = performance.now();
  try {
    return await storage.run(childScope(scope, name), fn);
  } finally {
    record(scope, name, performance.now() - start);
  }
}

/**
 * Time a synchronous phase of the current tool call.
 */
export function spanSync<T>(name: string, fn: () => T): T {
  if (traceFile === undefined) return fn();
  const scope = storage.getStore();
  if (!scope) return fn();

  const start = performance.now();
  try {
    return storage.run(childScope(scope, name), fn);
  } finally {
    record(scope, name, performance.now() - start);
  }
}
