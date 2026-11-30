/**
 * find response: node-cap truncation hint
 *
 * A zero-match find on a truncated snapshot must say the target may be past
 * the node cap. Every other find response stays unchanged.
 */
import { describe, it, expect } from 'vitest';
import {
  buildFindElementsResponse,
  FIND_TRUNCATION_HINT,
  type FindElementsMatch,
} from '../../../src/tools/response-builder.js';

const truncation = { kept: 2000, total: 4512 };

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
        `  <truncated kept="2000" total="4512" hint="${FIND_TRUNCATION_HINT}" />`,
        '</result>',
      ].join('\n')
    );
    expect(FIND_TRUNCATION_HINT).toMatch(/scroll/i);
    expect(FIND_TRUNCATION_HINT).toMatch(/narrow/i);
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
