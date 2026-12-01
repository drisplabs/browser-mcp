/**
 * Action Stabilization
 *
 * Stabilizes the page after actions: waits until the DOM is quiet and the
 * requests the action caused have completed. The timing policy lives in
 * `browser/page-stabilization.ts`.
 *
 * @module tools/action-stabilization
 */

import type { Page } from 'puppeteer-core';
import type { StabilizationResult } from '../delta/dom-stabilizer.js';
import { span } from '../lib/bench-trace.js';
import type { PageHandle } from '../browser/page-registry.js';
import type { BaseSnapshot } from '../snapshot/snapshot.types.js';
import type { RuntimeHealth } from '../state/health.types.js';
import { createHealthyRuntime } from '../state/health.types.js';
import { compileSnapshot } from '../snapshot/index.js';
import {
  stabilizePage,
  beginStabilizationWindow,
  ACTION_STABILIZATION_POLICY,
  type StabilizationPolicy,
} from '../browser/page-stabilization.js';

/**
 * Open the stabilization window for an action. Call it right before the
 * action runs and pass the result to {@link stabilizeAfterAction}, so the
 * wait covers the requests the action started and ignores ones (long polling,
 * analytics) that were already in flight.
 */
export function beginActionWindow(page: Page): number {
  return beginStabilizationWindow(page);
}

/**
 * Stabilize page after an action.
 *
 * Actions may trigger API calls that render after the DOM first goes quiet.
 * The wait ends once, for one quiet window, the DOM has not mutated, no
 * request has started, and every request started since `sinceSeq` has
 * completed. An action that triggers neither DOM changes nor requests costs
 * one quiet window: ~100 ms for clicks, ~350 ms for text input
 * (`INPUT_STABILIZATION_POLICY`, which waits out debounced requests). A
 * full navigation caused by the action is handled too: the wait continues on
 * the new document.
 *
 * Never throws: pages whose network never idles (analytics, long polling,
 * websockets) return with a warning when the budget runs out.
 *
 * @param page - Puppeteer Page instance
 * @param sinceSeq - From {@link beginActionWindow}; default: every in-flight request counts
 * @param policy - Timing policy (default: {@link ACTION_STABILIZATION_POLICY})
 * @returns Stabilization result with status
 */
export function stabilizeAfterAction(
  page: Page,
  sinceSeq?: number,
  policy: Readonly<StabilizationPolicy> = ACTION_STABILIZATION_POLICY
): Promise<StabilizationResult> {
  return span('stabilize', () => stabilizePage(page, policy, { sinceSeq }));
}

/**
 * Capture snapshot without recovery (fallback path).
 */
export async function captureSnapshotFallback(
  handle: PageHandle
): Promise<{ snapshot: BaseSnapshot; runtime_health: RuntimeHealth }> {
  const snapshot = await compileSnapshot(handle.cdp, handle.page, handle.page_id);
  return { snapshot, runtime_health: createHealthyRuntime() };
}
