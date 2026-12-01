/**
 * Interactivity Detection Parity Tests (#118)
 *
 * Runs interactivity detection in a real headless Chrome against every
 * benchmark fixture (bench/fixtures/*.html) and the test-only signal fixtures
 * (tests/fixtures/interactivity/*.html), and compares the detected elements and
 * their signals with golden files recorded from the original sequential
 * implementation. Any change to which elements are detected, or to their
 * signals, fails the test.
 *
 * Elements are keyed by a DOM path (tag, id and child index from the root), so
 * the golden files do not depend on backendNodeIds.
 *
 * Two views per fixture:
 * - `snapshot`: the candidates SnapshotCompiler.compile actually sends (capped
 *   by the snapshot's node limit), which is what tools see.
 * - `all-elements`: every element in the DOM sent as a candidate, uncapped.
 *   On heavy.html that is thousands of candidates, which also exercises the
 *   bounded concurrency.
 *
 * Skipped in CI unless RUN_INTEGRATION=true (requires Chrome installed).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SessionManager } from '../../src/browser/session-manager.js';
import type { PageHandle } from '../../src/browser/page-registry.js';
import { SnapshotCompiler } from '../../src/snapshot/snapshot-compiler.js';
import { extractDom } from '../../src/snapshot/extractors/dom-extractor.js';
import * as interactivity from '../../src/snapshot/extractors/interactivity-detector.js';
import { createExtractorContext } from '../../src/snapshot/extractors/types.js';
import type { RawDomNode, InteractivitySignals } from '../../src/snapshot/extractors/types.js';

// Wrap detectInteractivity so the test can see what SnapshotCompiler passes in
// and what comes back, without changing behaviour.
vi.mock('../../src/snapshot/extractors/interactivity-detector.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../src/snapshot/extractors/interactivity-detector.js')
    >();
  return { ...actual, detectInteractivity: vi.fn(actual.detectInteractivity) };
});

const skipIntegration = process.env.CI === 'true' && process.env.RUN_INTEGRATION !== 'true';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FIXTURE_DIRS = [join(ROOT, 'bench/fixtures'), join(ROOT, 'tests/fixtures/interactivity')];
const FIXTURES = FIXTURE_DIRS.flatMap((dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.html'))
    .sort()
    .map((f) => join(dir, f))
);
const GOLDEN_DIR = join(ROOT, 'tests/integration/__golden__/interactivity');

const ELEMENT_NODE = 1;

/** Stable, backendNodeId-free path for a node: tag#id[childIndex] from the root down. */
function domPath(id: number, domNodes: Map<number, RawDomNode>): string {
  const segments: string[] = [];
  let current: number | undefined = id;
  while (current !== undefined) {
    const node = domNodes.get(current);
    if (!node) break;
    const parent = node.parentId !== undefined ? domNodes.get(node.parentId) : undefined;
    const index = parent?.childNodeIds?.indexOf(current) ?? -1;
    const htmlId = node.attributes?.id;
    segments.push(`${node.nodeName.toLowerCase()}${htmlId ? `#${htmlId}` : ''}[${index}]`);
    current = node.parentId;
  }
  return segments.reverse().join('>');
}

interface ParityRecord {
  candidates: number;
  detected: Record<string, InteractivitySignals>;
}

function toRecord(
  candidates: number[],
  results: Map<number, InteractivitySignals>,
  domNodes: Map<number, RawDomNode>
): ParityRecord {
  const entries = [...results].map(([id, signals]) => [domPath(id, domNodes), signals] as const);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // Duplicate paths would collapse in Object.fromEntries and could hide a mismatch.
  const duplicates = entries.map(([path]) => path).filter((p, i, all) => i > 0 && all[i - 1] === p);
  expect(duplicates, 'DOM-path keys must be unique').toEqual([]);
  return { candidates: candidates.length, detected: Object.fromEntries(entries) };
}

function golden(fixture: string, view: string): string {
  return join(GOLDEN_DIR, `${basename(fixture, '.html')}.${view}.json`);
}

describe.skipIf(skipIntegration)('Interactivity detection parity', () => {
  let session: SessionManager;
  let handle: PageHandle;

  beforeAll(async () => {
    session = new SessionManager();
    await session.launch({ headless: true, isolated: true });
    handle = await session.createPage();
  }, 30000);

  afterAll(async () => {
    await session?.shutdown();
  });

  async function load(fixture: string): Promise<void> {
    await handle.page.goto(pathToFileURL(fixture).href, { waitUntil: 'load' });
  }

  describe.each(FIXTURES.map((f) => [basename(f), f]))('%s', (_name, fixture) => {
    it('snapshot candidates: detected elements and signals match the golden file', async () => {
      await load(fixture);
      const detect = vi.mocked(interactivity.detectInteractivity);
      detect.mockClear();

      await new SnapshotCompiler().compile(handle.cdp, handle.page, handle.page_id);

      expect(detect).toHaveBeenCalledTimes(1);
      const [, candidates, domNodes] = detect.mock.calls[0];
      const results = await (detect.mock.results[0].value as ReturnType<
        typeof interactivity.detectInteractivity
      >);
      await expect(
        `${JSON.stringify(toRecord(candidates, results, domNodes), null, 2)}\n`
      ).toMatchFileSnapshot(golden(fixture, 'snapshot'));
    }, 300000);

    it('all elements as candidates: detected elements and signals match the golden file', async () => {
      await load(fixture);
      const ctx = createExtractorContext(handle.cdp, { width: 1280, height: 720 });
      const dom = await extractDom(ctx);
      const candidates = [...dom.nodes.values()]
        .filter((n) => n.nodeType === ELEMENT_NODE)
        .map((n) => n.backendNodeId);

      const results = await interactivity.detectInteractivity(ctx, candidates, dom.nodes);

      await expect(
        `${JSON.stringify(toRecord(candidates, results, dom.nodes), null, 2)}\n`
      ).toMatchFileSnapshot(golden(fixture, 'all-elements'));
    }, 300000);
  });
});
