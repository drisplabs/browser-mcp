/**
 * find response: node-cap truncation hint
 *
 * A zero-match find on a truncated snapshot must say the target may be past
 * the node cap. Every other find response stays unchanged.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  buildFindElementsResponse,
  FIND_TRUNCATION_HINT,
  type FindElementsMatch,
} from '../../../src/tools/response-builder.js';
import { findElements } from '../../../src/tools/observation-tools.js';
import { StateManager } from '../../../src/state/state-manager.js';
import { escapeXml } from '../../../src/lib/text-utils.js';
import type { BaseSnapshot, ReadableNode } from '../../../src/snapshot/snapshot.types.js';
import type { ToolContext } from '../../../src/tools/tool-context.types.js';
import { createTestToolContext } from '../../helpers/test-tool-context.js';

const truncation = { kept: 2000, total: 4512 };
const hintLine = `  <truncated kept="2000" total="4512" hint="${escapeXml(FIND_TRUNCATION_HINT)}" />`;

const match: FindElementsMatch = {
  eid: 'abc123',
  kind: 'button',
  label: 'Row 12',
  selector: '#row-12',
  region: 'main',
};

describe('buildFindElementsResponse truncation hint', () => {
  it('adds a truncated hint on zero matches when the snapshot was truncated', () => {
    const xml = buildFindElementsResponse('page-1', 'snap-1', [], truncation);

    expect(xml).toBe(
      [
        '<result type="find" page_id="page-1" snapshot_id="snap-1" count="0">',
        hintLine,
        '</result>',
      ].join('\n')
    );
    expect(FIND_TRUNCATION_HINT).toMatch(/node cap/);
    expect(FIND_TRUNCATION_HINT).toMatch(/read_page/);
  });

  it('is unchanged on zero matches when the snapshot was not truncated', () => {
    const xml = buildFindElementsResponse('page-1', 'snap-1', []);

    expect(xml).toBe(
      '<result type="find" page_id="page-1" snapshot_id="snap-1" count="0">\n</result>'
    );
  });

  it('adds no hint when there are matches, even on a truncated snapshot', () => {
    const withTruncation = buildFindElementsResponse('page-1', 'snap-1', [match], truncation);
    const without = buildFindElementsResponse('page-1', 'snap-1', [match]);

    expect(withTruncation).toBe(without);
    expect(withTruncation).not.toContain('truncated');
  });
});

function makeSnapshot(meta: Partial<BaseSnapshot['meta']> = {}): BaseSnapshot {
  const node = {
    node_id: 'n1',
    backend_node_id: 100,
    frame_id: 'main-frame',
    loader_id: 'loader-1',
    kind: 'button',
    label: 'Row 12',
    where: { region: 'main' },
    layout: { bbox: { x: 0, y: 0, w: 100, h: 30 }, display: 'block', screen_zone: 'top-center' },
    state: { visible: true, enabled: true },
    find: { primary: '#row-12', alternates: [] },
  } as ReadableNode;

  return {
    snapshot_id: 'snap-1',
    url: 'https://example.com/',
    title: 'Big Table',
    captured_at: new Date().toISOString(),
    viewport: { width: 1280, height: 720 },
    nodes: [node],
    meta: { node_count: 1, interactive_count: 1, ...meta },
  };
}

function runFind(snapshot: BaseSnapshot, label: string): string {
  const ctx = createTestToolContext({
    resolveExistingPage: vi
      .fn()
      .mockReturnValue({ page_id: 'page-1', page: {} }) as ToolContext['resolveExistingPage'],
    getSnapshotStore: vi.fn().mockReturnValue({
      getByPageId: () => snapshot,
    }) as unknown as ToolContext['getSnapshotStore'],
    getStateManager: vi
      .fn()
      .mockReturnValue(new StateManager({ pageId: 'page-1' })) as ToolContext['getStateManager'],
  });

  return findElements({ page_id: 'page-1', label }, ctx);
}

describe('findElements truncation hint', () => {
  it('passes the stored snapshot truncation into a zero-match result', () => {
    const xml = runFind(makeSnapshot({ truncated: truncation }), 'Row 450');

    expect(xml).toContain('count="0"');
    expect(xml).toContain(hintLine);
  });

  it('adds no hint on zero matches when the stored snapshot was not truncated', () => {
    const xml = runFind(makeSnapshot(), 'Row 450');

    expect(xml).toBe(
      '<result type="find" page_id="page-1" snapshot_id="snap-1" count="0">\n</result>'
    );
  });
});
