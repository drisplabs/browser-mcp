/**
 * Bench Trace Tests
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureBenchTrace,
  isBenchTraceEnabled,
  traceToolCall,
  span,
  spanSync,
  type BenchTraceRecord,
} from '../../../src/lib/bench-trace.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readRecords(file: string): BenchTraceRecord[] {
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as BenchTraceRecord);
}

describe('bench-trace', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bench-trace-'));
    file = join(dir, 'trace.jsonl');
  });

  afterEach(() => {
    configureBenchTrace(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  it('is a pass-through and writes nothing when disabled', async () => {
    configureBenchTrace(undefined);
    expect(isBenchTraceEnabled()).toBe(false);

    const result = await traceToolCall('click', () => span('action', () => Promise.resolve(42)));
    expect(result).toBe(42);
    expect(spanSync('render', () => 'x')).toBe('x');
    expect(existsSync(file)).toBe(false);
  });

  it('records one line per tool call with nested span paths', async () => {
    configureBenchTrace(file);

    await traceToolCall('click', async () => {
      await span('action', () => sleep(5));
      await span('snapshot', async () => {
        await span('dom', () => sleep(5));
        spanSync('ax', () => undefined);
      });
      spanSync('render', () => undefined);
    });

    const [rec] = readRecords(file);
    expect(rec.tool).toBe('click');
    expect(rec.ok).toBe(true);
    expect(Object.keys(rec.spans).sort()).toEqual(
      ['action', 'render', 'snapshot', 'snapshot/ax', 'snapshot/dom'].sort()
    );
    expect(rec.spans.snapshot).toBeGreaterThanOrEqual(rec.spans['snapshot/dom']);
    expect(rec.total_ms).toBeGreaterThanOrEqual(rec.spans.action + rec.spans.snapshot);
  });

  it('sums repeated spans with the same path', async () => {
    configureBenchTrace(file);

    await traceToolCall('type', async () => {
      await span('stabilize', () => sleep(3));
      await span('stabilize', () => sleep(3));
    });

    const [rec] = readRecords(file);
    expect(rec.spans.stabilize).toBeGreaterThanOrEqual(5);
  });

  it('keeps concurrent traces isolated', async () => {
    configureBenchTrace(file);

    await Promise.all([
      traceToolCall('a', () => span('only_a', () => sleep(5))),
      traceToolCall('b', () => span('only_b', () => sleep(5))),
    ]);

    const recs = readRecords(file);
    const a = recs.find((r) => r.tool === 'a');
    const b = recs.find((r) => r.tool === 'b');
    expect(Object.keys(a!.spans)).toEqual(['only_a']);
    expect(Object.keys(b!.spans)).toEqual(['only_b']);
  });

  it('marks failures via thrown errors and the isOk predicate', async () => {
    configureBenchTrace(file);

    await expect(traceToolCall('boom', () => Promise.reject(new Error('fail')))).rejects.toThrow(
      'fail'
    );
    await traceToolCall(
      'soft',
      () => Promise.resolve({ isError: true }),
      (r) => !r.isError
    );

    const recs = readRecords(file);
    expect(recs.map((r) => [r.tool, r.ok])).toEqual([
      ['boom', false],
      ['soft', false],
    ]);
  });

  it('ignores spans outside a tool call', async () => {
    configureBenchTrace(file);
    await span('orphan', () => Promise.resolve());
    expect(existsSync(file)).toBe(false);
  });
});
