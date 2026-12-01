import { describe, it, expect, beforeEach } from 'vitest';
import {
  detectInteractivity,
  MAX_CONCURRENT_CDP_REQUESTS,
} from '../../../../src/snapshot/extractors/interactivity-detector.js';
import { createExtractorContext } from '../../../../src/snapshot/extractors/types.js';
import { createMockCdpClient, MockCdpClient } from '../../../mocks/cdp-client.mock.js';
import type { RawDomNode } from '../../../../src/snapshot/extractors/types.js';

describe('Interactivity Detector', () => {
  let mockCdp: MockCdpClient;

  beforeEach(() => {
    mockCdp = createMockCdpClient();
  });

  function makeDomNode(backendNodeId: number, attrs?: Record<string, string>): RawDomNode {
    return {
      nodeId: backendNodeId,
      backendNodeId,
      nodeName: 'DIV',
      nodeType: 1,
      attributes: attrs,
    };
  }

  describe('tabindex detection', () => {
    it('should detect tabindex=0 as interactive', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10, { tabindex: '0' }));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'default' }],
      });
      mockCdp.setResponse('DOM.resolveNode', { object: { objectId: 'obj-10' } });
      mockCdp.setResponse('DOMDebugger.getEventListeners', { listeners: [] });
      mockCdp.setResponse('Runtime.releaseObject', {});

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.has(10)).toBe(true);
      expect(result.get(10)!.has_tabindex).toBe(true);
    });

    it('should NOT detect tabindex=-1 as interactive', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10, { tabindex: '-1' }));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'default' }],
      });
      mockCdp.setResponse('DOM.resolveNode', { object: { objectId: 'obj-10' } });
      mockCdp.setResponse('DOMDebugger.getEventListeners', { listeners: [] });
      mockCdp.setResponse('Runtime.releaseObject', {});

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.has(10)).toBe(false);
    });
  });

  describe('cursor:pointer detection', () => {
    it('should detect cursor:pointer as interactive', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'pointer' }],
      });

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.has(10)).toBe(true);
      expect(result.get(10)!.has_cursor_pointer).toBe(true);
    });

    it('should short-circuit and skip listener checks when cursor:pointer detected', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'pointer' }],
      });

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      await detectInteractivity(ctx, [10], domNodes);

      // DOM.resolveNode should NOT be called since cursor:pointer short-circuits
      const resolveNodeCalls = mockCdp.sendSpy.mock.calls.filter(
        (c: unknown[]) => c[0] === 'DOM.resolveNode'
      );
      expect(resolveNodeCalls).toHaveLength(0);
    });
  });

  describe('event listener detection', () => {
    it('should detect click listener on self', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'default' }],
      });
      mockCdp.setResponse('DOM.resolveNode', { object: { objectId: 'obj-10' } });
      mockCdp.setResponse('DOMDebugger.getEventListeners', {
        listeners: [
          {
            type: 'click',
            useCapture: false,
            passive: false,
            once: false,
            scriptId: '1',
            lineNumber: 1,
            columnNumber: 1,
          },
        ],
      });
      mockCdp.setResponse('Runtime.releaseObject', {});

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.has(10)).toBe(true);
      expect(result.get(10)!.has_click_listener).toBe(true);
      expect(result.get(10)!.listener_source).toBe('self');
    });

    it('should detect delegated click listener on ancestor', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10));
      domNodes.get(10)!.parentId = 5;
      domNodes.set(5, makeDomNode(5));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'default' }],
      });
      mockCdp.setResponse('DOM.resolveNode', (params) => {
        const bid = params!.backendNodeId as number;
        return { object: { objectId: `obj-${bid}` } };
      });
      mockCdp.setResponse('DOMDebugger.getEventListeners', (params) => {
        const objId = params!.objectId as string;
        if (objId === 'obj-5') {
          return {
            listeners: [
              {
                type: 'click',
                useCapture: false,
                passive: false,
                once: false,
                scriptId: '1',
                lineNumber: 1,
                columnNumber: 1,
              },
            ],
          };
        }
        return { listeners: [] };
      });
      mockCdp.setResponse('Runtime.releaseObject', {});

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.has(10)).toBe(true);
      expect(result.get(10)!.has_click_listener).toBe(true);
      expect(result.get(10)!.listener_source).toBe('ancestor');
    });

    it('should detect mousedown and pointerdown as click events', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'default' }],
      });
      mockCdp.setResponse('DOM.resolveNode', { object: { objectId: 'obj-10' } });
      mockCdp.setResponse('DOMDebugger.getEventListeners', {
        listeners: [
          {
            type: 'pointerdown',
            useCapture: false,
            passive: false,
            once: false,
            scriptId: '1',
            lineNumber: 1,
            columnNumber: 1,
          },
        ],
      });
      mockCdp.setResponse('Runtime.releaseObject', {});

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.has(10)).toBe(true);
      expect(result.get(10)!.has_click_listener).toBe(true);
    });

    it('should return empty map when no signals found', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'default' }],
      });
      mockCdp.setResponse('DOM.resolveNode', { object: { objectId: 'obj-10' } });
      mockCdp.setResponse('DOMDebugger.getEventListeners', { listeners: [] });
      mockCdp.setResponse('Runtime.releaseObject', {});

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.size).toBe(0);
    });
  });

  describe('error resilience', () => {
    it('should handle CDP errors gracefully and still return tabindex results', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10, { tabindex: '0' }));

      mockCdp.setError('DOM.pushNodesByBackendIdsToFrontend', new Error('Target closed'));

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.has(10)).toBe(true);
      expect(result.get(10)!.has_tabindex).toBe(true);
    });

    it('should return empty map for empty candidateIds', async () => {
      const domNodes = new Map<number, RawDomNode>();

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [], domNodes);

      expect(result.size).toBe(0);
    });
  });

  describe('batching', () => {
    it('reads cursor from one DOMSnapshot pass for elements with layout', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10));
      domNodes.set(11, makeDomNode(11));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100, 101] });
      mockCdp.setResponse('DOMSnapshot.captureSnapshot', {
        strings: ['pointer', 'auto'],
        documents: [
          {
            nodes: { backendNodeId: [10, 11] },
            layout: { nodeIndex: [0, 1], styles: [[0], [1]] },
          },
        ],
      });
      mockCdp.setResponse('DOM.resolveNode', { object: { objectId: 'obj' } });
      mockCdp.setResponse('DOMDebugger.getEventListeners', { listeners: [] });

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10, 11], domNodes);

      expect(result.get(10)?.has_cursor_pointer).toBe(true);
      expect(result.has(11)).toBe(false);
      const styleCalls = mockCdp.sendSpy.mock.calls.filter(
        (c: unknown[]) => c[0] === 'CSS.getComputedStyleForNode'
      );
      expect(styleCalls).toHaveLength(0);
    });

    it('falls back to per-node computed style for nodes missing from the snapshot', async () => {
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(10, makeDomNode(10));

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: [100] });
      mockCdp.setResponse('DOMSnapshot.captureSnapshot', {
        strings: [],
        documents: [{ nodes: { backendNodeId: [] }, layout: { nodeIndex: [], styles: [] } }],
      });
      mockCdp.setResponse('CSS.getComputedStyleForNode', {
        computedStyle: [{ name: 'cursor', value: 'pointer' }],
      });

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, [10], domNodes);

      expect(result.get(10)?.has_cursor_pointer).toBe(true);
    });

    it('releases listener probe objects with one object group release', async () => {
      const domNodes = new Map<number, RawDomNode>();
      for (let id = 10; id < 20; id++) domNodes.set(id, makeDomNode(id));
      const ids = [...domNodes.keys()];

      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: ids });
      mockCdp.setResponse('CSS.getComputedStyleForNode', { computedStyle: [] });
      mockCdp.setResponse('DOM.resolveNode', { object: { objectId: 'obj' } });
      mockCdp.setResponse('DOMDebugger.getEventListeners', { listeners: [] });

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      await detectInteractivity(ctx, ids, domNodes);

      const methods = mockCdp.sendSpy.mock.calls.map((c: unknown[]) => c[0]);
      expect(methods.filter((m) => m === 'Runtime.releaseObjectGroup')).toHaveLength(1);
      expect(methods.filter((m) => m === 'Runtime.releaseObject')).toHaveLength(0);
    });

    it('bounds in-flight CDP requests for thousands of candidates', async () => {
      const count = 3000;
      const domNodes = new Map<number, RawDomNode>();
      domNodes.set(1, makeDomNode(1));
      const ids: number[] = [];
      for (let i = 0; i < count; i++) {
        const id = 10 + i;
        domNodes.set(id, { ...makeDomNode(id), parentId: 1 });
        ids.push(id);
      }

      let inFlight = 0;
      let maxInFlight = 0;
      const slow = <T>(value: T): Promise<T> => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<T>((resolve) =>
          setTimeout(() => {
            inFlight--;
            resolve(value);
          }, 0)
        );
      };
      mockCdp.setResponse('DOM.pushNodesByBackendIdsToFrontend', { nodeIds: ids });
      mockCdp.setResponse('CSS.getComputedStyleForNode', () =>
        slow({ computedStyle: [{ name: 'cursor', value: 'auto' }] })
      );
      mockCdp.setResponse('DOM.resolveNode', () => slow({ object: { objectId: 'obj' } }));
      mockCdp.setResponse('DOMDebugger.getEventListeners', () => slow({ listeners: [] }));

      const ctx = createExtractorContext(mockCdp, { width: 1280, height: 720 });
      const result = await detectInteractivity(ctx, ids, domNodes);

      expect(result.size).toBe(0);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(MAX_CONCURRENT_CDP_REQUESTS);
    });
  });
});
