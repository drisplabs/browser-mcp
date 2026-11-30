/**
 * Snapshot Compiler — node-cap truncation metadata
 *
 * When max_nodes drops candidate nodes, meta.truncated records how many were
 * kept out of how many found. Under the cap, meta carries no truncated field.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Page } from 'puppeteer-core';
import { SnapshotCompiler } from '../../../src/snapshot/snapshot-compiler.js';
import { createMockCdpClient, MockCdpClient } from '../../mocks/cdp-client.mock.js';
import { createMockPage } from '../../mocks/puppeteer.mock.js';

const BUTTON_COUNT = 5;
const FIRST_BUTTON_ID = 10;

function buildButtonsDom() {
  const buttons = Array.from({ length: BUTTON_COUNT }, (_, i) => ({
    nodeId: FIRST_BUTTON_ID + i,
    backendNodeId: FIRST_BUTTON_ID + i,
    nodeType: 1,
    nodeName: 'BUTTON',
    attributes: ['id', `btn-${i}`],
    children: [],
  }));

  return {
    root: {
      nodeId: 1,
      backendNodeId: 1,
      nodeType: 9,
      nodeName: '#document',
      children: [
        {
          nodeId: 2,
          backendNodeId: 2,
          nodeType: 1,
          nodeName: 'HTML',
          children: [
            { nodeId: 3, backendNodeId: 3, nodeType: 1, nodeName: 'BODY', children: buttons },
          ],
        },
      ],
    },
  };
}

function buildButtonsAxTree() {
  return {
    nodes: Array.from({ length: BUTTON_COUNT }, (_, i) => ({
      nodeId: `ax-${i}`,
      backendDOMNodeId: FIRST_BUTTON_ID + i,
      role: { value: 'button' },
      name: { value: `Button ${i}` },
      ignored: false,
      properties: [],
    })),
  };
}

describe('SnapshotCompiler - node-cap truncation', () => {
  let mockCdp: MockCdpClient;
  let mockPage: Page;

  beforeEach(() => {
    mockCdp = createMockCdpClient();
    mockPage = createMockPage({
      url: 'https://example.com/',
      title: 'Truncation Test',
    }) as unknown as Page;
    mockCdp.setResponse('DOM.getDocument', buildButtonsDom());
    mockCdp.setResponse('Accessibility.getFullAXTree', buildButtonsAxTree());
    mockCdp.setResponse('DOM.getBoxModel', {
      model: { content: [0, 0, 100, 0, 100, 30, 0, 30], width: 100, height: 30 },
    });
    mockCdp.setResponse('CSS.getComputedStyleForNode', {
      computedStyle: [
        { name: 'display', value: 'block' },
        { name: 'visibility', value: 'visible' },
      ],
    });
    mockCdp.setResponse('Page.getFrameTree', {
      frameTree: { frame: { id: 'main-frame', loaderId: 'loader-1' } },
    });
  });

  it('records kept and total counts when max_nodes drops nodes', async () => {
    const compiler = new SnapshotCompiler({ max_nodes: 3 });
    const snapshot = await compiler.compile(mockCdp, mockPage, 'page-1');

    expect(snapshot.meta.truncated).toEqual({ kept: 3, total: BUTTON_COUNT });
  });

  it('omits truncated when every node fits under the cap', async () => {
    const compiler = new SnapshotCompiler({ max_nodes: 100 });
    const snapshot = await compiler.compile(mockCdp, mockPage, 'page-1');

    expect(snapshot.meta).not.toHaveProperty('truncated');
  });
});
