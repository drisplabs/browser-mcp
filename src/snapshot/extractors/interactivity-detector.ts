/**
 * Interactivity Detector
 *
 * Detects implicit interactivity signals on non-semantic elements:
 * - Event listeners (click/mousedown/pointerdown) on self or ancestors
 * - CSS cursor: pointer
 * - tabindex >= 0
 *
 * @module snapshot/extractors/interactivity-detector
 *
 * CDP Domains:
 * - DOM: pushNodesByBackendIdsToFrontend, resolveNode
 * - CSS: getComputedStyleForNode
 * - DOMDebugger: getEventListeners
 * - Runtime: releaseObjectGroup
 *
 * Performance: the per-node CDP requests are independent, so they are sent
 * concurrently with at most {@link MAX_CONCURRENT_CDP_REQUESTS} in flight
 * instead of one round trip at a time. Detection runs in passes:
 *   1. tabindex from DOM attributes (no CDP)
 *   2. cursor for every candidate (one CSS request each, concurrent)
 *   3. listener probes, only for candidates still unclassified and their
 *      ancestors (concurrent)
 *   4. classification, replayed sequentially in candidate order over the
 *      probe results, so the ancestor cache behaves exactly as it did when
 *      every request was awaited in turn.
 */

import type { ExtractorContext, RawDomNode, InteractivitySignals } from './types.js';
import { mapConcurrent } from '../../lib/map-concurrent.js';

/** Event types that indicate click interactivity */
const CLICK_EVENT_TYPES = new Set(['click', 'mousedown', 'pointerdown']);

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/** Maximum ancestor levels to walk for delegated event detection */
const MAX_ANCESTOR_DEPTH = 5;

/**
 * Maximum CDP requests in flight at once during detection. Keeps a page with
 * thousands of candidates from flooding the CDP session while still
 * pipelining enough requests to hide round-trip latency.
 */
export const MAX_CONCURRENT_CDP_REQUESTS = 32;

/** Object group for remote objects created by listener probes, released in one call. */
const OBJECT_GROUP_PREFIX = 'drisp-interactivity';
let objectGroupCounter = 0;

/**
 * CDP event listener structure from DOMDebugger.getEventListeners
 */
interface CdpEventListener {
  type: string;
  useCapture: boolean;
  passive: boolean;
  once: boolean;
  scriptId: string;
  lineNumber: number;
  columnNumber: number;
  handler?: { objectId?: string };
}

/**
 * Outcome of probing one node for click listeners:
 * - `click`: has a click/mousedown/pointerdown listener
 * - `none`: listeners read, none of them click-like
 * - `no-object`: resolveNode returned no objectId
 * - `error`: resolveNode or getEventListeners failed
 */
type ListenerProbe = 'click' | 'none' | 'no-object' | 'error';

/**
 * Detect implicit interactivity signals on non-interactive elements.
 *
 * @param ctx - Extractor context with CDP client
 * @param candidateIds - backendNodeIds of non-interactive nodes to check
 * @param domNodes - DOM tree for attribute lookup and ancestor walking
 * @returns Map of backendNodeId → InteractivitySignals (only for nodes with positive signals)
 */
export async function detectInteractivity(
  ctx: ExtractorContext,
  candidateIds: number[],
  domNodes: Map<number, RawDomNode>
): Promise<Map<number, InteractivitySignals>> {
  const results = new Map<number, InteractivitySignals>();

  if (candidateIds.length === 0) return results;

  const { cdp } = ctx;

  // Phase 1: Check tabindex from DOM attributes (free — no CDP calls)
  const tabindexResults = new Map<number, boolean>();
  for (const id of candidateIds) {
    const domNode = domNodes.get(id);
    if (domNode?.attributes?.tabindex !== undefined) {
      const tabindex = parseInt(domNode.attributes.tabindex, 10);
      tabindexResults.set(id, !isNaN(tabindex) && tabindex >= 0);
    }
  }

  // Phase 2: Batch resolve backendNodeIds → nodeIds for CSS and event listener checks
  let nodeIdMap: Map<number, number>;
  try {
    const pushResult = await cdp.send<{ nodeIds: number[] }>(
      'DOM.pushNodesByBackendIdsToFrontend',
      { backendNodeIds: candidateIds }
    );
    nodeIdMap = new Map<number, number>();
    for (let i = 0; i < candidateIds.length; i++) {
      if (pushResult.nodeIds[i] !== 0) {
        nodeIdMap.set(candidateIds[i], pushResult.nodeIds[i]);
      }
    }
  } catch {
    // If push fails, return what we have from tabindex
    for (const [id, hasTabindex] of tabindexResults) {
      if (hasTabindex) {
        results.set(id, {
          has_click_listener: false,
          has_cursor_pointer: false,
          has_tabindex: true,
          listener_source: 'none',
        });
      }
    }
    return results;
  }

  // Only candidates the frontend could resolve are checked further.
  const resolved = candidateIds.filter((id) => nodeIdMap.has(id));

  // Phase 3: cursor:pointer for every resolved candidate. One DOMSnapshot
  // pass covers nodes with a layout object; the rest fall back to a
  // per-node computed style request, sent concurrently.
  const hasCursorPointer = new Map<number, boolean>();
  const snapshotCursors = await captureCursors(cdp);
  const needStyleRequest: number[] = [];
  for (const id of resolved) {
    const cursor = snapshotCursorFor(id, domNodes, snapshotCursors);
    if (cursor === undefined) {
      needStyleRequest.push(id);
    } else {
      hasCursorPointer.set(id, cursor === 'pointer');
    }
  }
  const requested = await mapConcurrent(
    needStyleRequest,
    MAX_CONCURRENT_CDP_REQUESTS,
    async (backendNodeId) => {
      try {
        const styleResult = await cdp.send<{
          computedStyle: { name: string; value: string }[];
        }>('CSS.getComputedStyleForNode', { nodeId: nodeIdMap.get(backendNodeId)! });
        const cursorProp = styleResult.computedStyle.find((p) => p.name === 'cursor');
        return cursorProp?.value === 'pointer';
      } catch {
        // CSS check failed — continue with other signals
        return false;
      }
    }
  );
  needStyleRequest.forEach((id, i) => hasCursorPointer.set(id, requested[i]));

  // A candidate with cursor:pointer or tabindex is classified without listener checks.
  const unclassified = resolved.filter(
    (id) => !hasCursorPointer.get(id) && !(tabindexResults.get(id) ?? false)
  );

  // Phase 4: probe click listeners on every node the sequential walk could ask
  // about: each unclassified candidate and up to MAX_ANCESTOR_DEPTH ancestors.
  const probeIds = new Set<number>();
  for (const id of unclassified) {
    probeIds.add(id);
    for (const ancestorId of ancestorsOf(id, domNodes)) {
      probeIds.add(ancestorId);
    }
  }
  const probes =
    probeIds.size > 0 ? await probeListeners(cdp, [...probeIds]) : new Map<number, ListenerProbe>();

  // Phase 5: classify in candidate order. Sequential on purpose: the ancestor
  // cache makes a candidate's result depend on the candidates checked before it.
  const ancestorListenerCache = new Map<number, boolean>();
  for (const backendNodeId of resolved) {
    const signals: InteractivitySignals = {
      has_click_listener: false,
      has_cursor_pointer: hasCursorPointer.get(backendNodeId) ?? false,
      has_tabindex: tabindexResults.get(backendNodeId) ?? false,
      listener_source: 'none',
    };

    // Short-circuit: no listener checks if we already have a positive signal
    if (signals.has_cursor_pointer || signals.has_tabindex) {
      results.set(backendNodeId, signals);
      continue;
    }

    if (probes.get(backendNodeId) === 'click') {
      signals.has_click_listener = true;
      signals.listener_source = 'self';
    } else if (checkAncestorListeners(backendNodeId, domNodes, probes, ancestorListenerCache)) {
      signals.has_click_listener = true;
      signals.listener_source = 'ancestor';
    }

    if (signals.has_click_listener) {
      results.set(backendNodeId, signals);
    }
  }

  return results;
}

/** Subset of the DOMSnapshot.captureSnapshot response used here. */
interface DomSnapshotResponse {
  documents: {
    nodes: { backendNodeId?: number[] };
    layout: { nodeIndex: number[]; styles: number[][] };
  }[];
  strings: string[];
}

/**
 * Computed `cursor` of every node that has a layout object, across all
 * documents (frames and shadow trees) in the snapshot, keyed by
 * backendNodeId. Returns an empty map if the snapshot fails, so every
 * candidate falls back to a per-node style request.
 */
async function captureCursors(cdp: ExtractorContext['cdp']): Promise<Map<number, string>> {
  const cursors = new Map<number, string>();
  try {
    const snapshot = await cdp.send<DomSnapshotResponse>('DOMSnapshot.captureSnapshot', {
      computedStyles: ['cursor'],
    });
    for (const doc of snapshot.documents) {
      const backendIds = doc.nodes.backendNodeId ?? [];
      doc.layout.nodeIndex.forEach((nodeIndex, layoutIndex) => {
        const backendNodeId = backendIds[nodeIndex];
        const styleIndex = doc.layout.styles[layoutIndex]?.[0];
        if (backendNodeId === undefined || styleIndex === undefined) return;
        if (!cursors.has(backendNodeId)) {
          cursors.set(backendNodeId, snapshot.strings[styleIndex]);
        }
      });
    }
  } catch {
    // Fall back to per-node requests
  }
  return cursors;
}

/**
 * The snapshot cursor for a candidate, or undefined when it must be read with
 * CSS.getComputedStyleForNode instead. The snapshot is used only where it
 * gives the same answer: elements, and text nodes whose parent is an element
 * (getComputedStyleForNode answers for a text node with its parent element's
 * style, and fails when there is no parent element).
 */
function snapshotCursorFor(
  backendNodeId: number,
  domNodes: Map<number, RawDomNode>,
  cursors: Map<number, string>
): string | undefined {
  const node = domNodes.get(backendNodeId);
  if (!node) return undefined;
  if (node.nodeType === TEXT_NODE) {
    const parent = node.parentId !== undefined ? domNodes.get(node.parentId) : undefined;
    if (parent?.nodeType !== ELEMENT_NODE) return undefined;
  } else if (node.nodeType !== ELEMENT_NODE) {
    return undefined;
  }
  return cursors.get(backendNodeId);
}

/** Up to MAX_ANCESTOR_DEPTH ancestors of a node, nearest first. */
function ancestorsOf(backendNodeId: number, domNodes: Map<number, RawDomNode>): number[] {
  const ancestors: number[] = [];
  let currentId = backendNodeId;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const parentId = domNodes.get(currentId)?.parentId;
    if (parentId === undefined) break;
    ancestors.push(parentId);
    currentId = parentId;
  }
  return ancestors;
}

/**
 * Probe each node for click listeners, concurrently and bounded. Remote
 * objects are created in one object group and released with a single call.
 */
async function probeListeners(
  cdp: ExtractorContext['cdp'],
  backendNodeIds: number[]
): Promise<Map<number, ListenerProbe>> {
  const objectGroup = `${OBJECT_GROUP_PREFIX}-${++objectGroupCounter}`;
  try {
    const outcomes = await mapConcurrent(
      backendNodeIds,
      MAX_CONCURRENT_CDP_REQUESTS,
      async (backendNodeId): Promise<ListenerProbe> => {
        try {
          const resolveResult = await cdp.send<{ object: { objectId?: string } }>(
            'DOM.resolveNode',
            { backendNodeId, objectGroup }
          );
          const objectId = resolveResult.object.objectId;
          if (!objectId) return 'no-object';

          const listenersResult = await cdp.send<{ listeners: CdpEventListener[] }>(
            'DOMDebugger.getEventListeners',
            { objectId }
          );
          return listenersResult.listeners.some((l) => CLICK_EVENT_TYPES.has(l.type))
            ? 'click'
            : 'none';
        } catch {
          return 'error';
        }
      }
    );
    const probes = new Map<number, ListenerProbe>();
    backendNodeIds.forEach((id, i) => probes.set(id, outcomes[i]));
    return probes;
  } finally {
    // Release the remote objects to prevent memory leaks
    try {
      await cdp.send('Runtime.releaseObjectGroup', { objectGroup });
    } catch {
      // Ignore release failures
    }
  }
}

/**
 * Walk up the ancestor chain looking for a delegated click listener, using
 * the probe results. Results are cached across candidates when siblings share
 * parents. The cache rules match the original one-request-at-a-time walk:
 * a cached ancestor ends the walk with its cached value, a failed probe caches
 * `false` and keeps walking, and a node without a remote object is not cached.
 */
function checkAncestorListeners(
  backendNodeId: number,
  domNodes: Map<number, RawDomNode>,
  probes: Map<number, ListenerProbe>,
  cache: Map<number, boolean>
): boolean {
  for (const parentId of ancestorsOf(backendNodeId, domNodes)) {
    const cached = cache.get(parentId);
    if (cached !== undefined) return cached;

    const probe = probes.get(parentId) ?? 'error';
    if (probe === 'click') {
      cache.set(parentId, true);
      return true;
    }
    if (probe === 'none' || probe === 'error') {
      cache.set(parentId, false);
    }
  }
  return false;
}
