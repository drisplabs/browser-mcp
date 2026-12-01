/**
 * Page Stabilization
 *
 * Decides when a page has settled after an action or a navigation, so the
 * snapshot that follows includes what the action caused.
 *
 * IMPORTANT: This module uses PageNetworkTracker for network idle detection.
 * Unlike Puppeteer's waitForNetworkIdle(), the tracker monitors actual
 * request/response events and works for in-page actions (not just navigation
 * load states).
 */

import type { Page } from 'puppeteer-core';
import {
  getOrCreateTracker,
  type PageNetworkTracker,
  type RequestFilter,
} from './page-network-tracker.js';
import { stabilizeDom, type StabilizationResult } from '../delta/dom-stabilizer.js';
import { span } from '../lib/bench-trace.js';

/** Default timeout for network idle waiting after actions (ms) */
export const ACTION_NETWORK_IDLE_TIMEOUT_MS = 3000;

/** Default timeout for network idle waiting after navigation (ms) */
export const NAVIGATION_NETWORK_IDLE_TIMEOUT_MS = 5000;

/** Default quiet window for {@link waitForNetworkQuiet} (ms) */
export const DEFAULT_QUIET_WINDOW_MS = 500;

/**
 * How long to wait, and for how much quiet, before calling a page settled.
 */
export interface StabilizationPolicy {
  /**
   * Overall budget (ms). When it runs out, stabilization returns with a
   * warning instead of throwing: pages with long polling, streaming or
   * constant animation never settle.
   */
  timeoutMs: number;
  /**
   * Quiet window (ms). The page is settled once this long passes with no DOM
   * mutation, no network activity, and no request in flight that started after
   * the stabilization window opened.
   */
  quietWindowMs: number;
  /**
   * Quiet window for the first round only (ms), when it should be longer than
   * `quietWindowMs`. Default: `quietWindowMs`.
   */
  initialQuietWindowMs?: number;
  /** Cap on a single DOM-quiet wait (ms), for pages that never stop mutating. */
  domTimeoutMs: number;
  /**
   * Navigations only: stream requests (media, EventSource) that started before
   * the navigation resolved (domcontentloaded) and are still open this long
   * after it stop counting (ms). Such streams can stay open forever and would
   * otherwise hold the navigation for its whole budget. Fetch, XHR, scripts
   * and other requests keep counting until the budget: a page's first data
   * request may legitimately take seconds.
   */
  preReadyRequestGraceMs?: number;
}

/** Policy for in-page actions: click, select, hover, scroll. */
export const ACTION_STABILIZATION_POLICY: Readonly<StabilizationPolicy> = {
  timeoutMs: ACTION_NETWORK_IDLE_TIMEOUT_MS,
  quietWindowMs: 100,
  domTimeoutMs: 2000,
};

/**
 * Policy for text input: type and press.
 *
 * A controlled input's value change is not a DOM mutation, and typeahead
 * search usually debounces its request by 150-300 ms. So the first round needs
 * 350 ms with no DOM mutation and no new request before the page counts as
 * settled, enough to see a 300 ms debounced request start.
 */
export const INPUT_STABILIZATION_POLICY: Readonly<StabilizationPolicy> = {
  timeoutMs: ACTION_NETWORK_IDLE_TIMEOUT_MS,
  quietWindowMs: 100,
  initialQuietWindowMs: 350,
  domTimeoutMs: 2000,
};

/** Policy for navigations: navigate, reload, go_back, go_forward. */
export const NAVIGATION_STABILIZATION_POLICY: Readonly<StabilizationPolicy> = {
  timeoutMs: NAVIGATION_NETWORK_IDLE_TIMEOUT_MS,
  quietWindowMs: 100,
  domTimeoutMs: 2000,
  preReadyRequestGraceMs: 1500,
};

/** Options for {@link stabilizePage}. */
export interface StabilizePageOptions {
  /** From {@link beginStabilizationWindow}; default: every tracked request counts. */
  sinceSeq?: number;
  /**
   * Stream requests (media, EventSource) with a sequence number up to `seq`
   * stop counting at `atMs` (epoch ms), both as in flight and as activity.
   * Set by {@link navigateAndStabilize} from `preReadyRequestGraceMs`.
   */
  ignoreOlder?: { seq: number; atMs: number };
}

/**
 * Get the page's network tracker, attaching it if it isn't yet (pages created
 * outside SessionManager).
 */
function ensureTracker(page: Page): PageNetworkTracker {
  const tracker = getOrCreateTracker(page);
  if (!tracker.isAttached()) {
    tracker.attach(page);
  }
  return tracker;
}

/**
 * Open a stabilization window. Call it right before the action and pass the
 * result to {@link stabilizePage} as `sinceSeq`, so the wait covers exactly
 * the requests the action caused and not ones already in flight before it.
 */
export function beginStabilizationWindow(page: Page): number {
  return ensureTracker(page).getRequestSeq();
}

/**
 * Wait until the page has settled after an action or navigation.
 *
 * The page is settled when, for one quiet window, the DOM has not mutated,
 * there has been no network activity (no request started, no stalled response
 * body resumed), and every request started since `sinceSeq` has finished.
 * Fetch/XHR/EventSource/media count as finished once their headers are in and
 * the body has stopped receiving data. Each round waits for DOM quiet first.
 * If a request is in flight or there was network activity during that wait,
 * it waits for the network and then for DOM quiet again, which catches the
 * render the response triggers.
 *
 * Never throws. If the page has not settled when the budget runs out, the
 * result carries a warning.
 *
 * @param page - Puppeteer Page instance
 * @param policy - Timing policy (action, input or navigation)
 * @param options - Which requests count
 */
export async function stabilizePage(
  page: Page,
  policy: Readonly<StabilizationPolicy>,
  options: StabilizePageOptions = {}
): Promise<StabilizationResult> {
  const tracker = ensureTracker(page);
  const baseSinceSeq = options.sinceSeq;
  const ignoreOlder = options.ignoreOlder;
  const start = Date.now();
  const deadline = start + policy.timeoutMs;
  let mutationCount = 0;
  let navigated = false;
  let firstRound = true;

  const filter = (): RequestFilter => ({
    sinceSeq: baseSinceSeq,
    ignoreStreamsUpToSeq:
      ignoreOlder && Date.now() >= ignoreOlder.atMs ? ignoreOlder.seq : undefined,
  });

  const finish = (status: StabilizationResult['status'], warning?: string): StabilizationResult => {
    const navWarning = navigated ? 'Navigation detected during stabilization' : undefined;
    const combined = [navWarning, warning].filter(Boolean).join('. ') || undefined;
    return {
      status,
      waitTimeMs: Date.now() - start,
      mutationCount,
      ...(combined ? { warning: combined } : {}),
    };
  };

  for (;;) {
    const activityMark = tracker.getActivityMark();
    const quietWindowMs = firstRound
      ? (policy.initialQuietWindowMs ?? policy.quietWindowMs)
      : policy.quietWindowMs;
    firstRound = false;
    const remaining = deadline - Date.now();
    const dom = await stabilizeDom(page, {
      quietWindowMs,
      maxTimeoutMs: Math.max(quietWindowMs, Math.min(policy.domTimeoutMs, remaining)),
    });
    mutationCount += dom.mutationCount ?? 0;

    // page.evaluate failed: the document is being replaced by a navigation.
    if (dom.status === 'error') navigated = true;

    const networkActivity = tracker.hasActivitySince(activityMark, filter());
    const pending = tracker.getInflightCount(filter());

    if (dom.status === 'stable' && pending === 0 && !networkActivity) {
      return finish('stable');
    }

    let left = deadline - Date.now();
    if (left <= 0) {
      if (dom.status === 'error') return finish('error', dom.warning);
      return finish(
        dom.status,
        pending > 0 ? 'Network did not reach idle state within timeout' : dom.warning
      );
    }

    // After a navigation, pause for one quiet window even if nothing is in
    // flight, so a document that isn't ready yet isn't polled in a tight loop.
    const networkQuietMs = dom.status === 'error' ? policy.quietWindowMs : 0;
    let idle = false;
    for (;;) {
      // Until pre-ready streams stop counting, wait only up to that point,
      // then re-check without them.
      const untilIgnore =
        ignoreOlder && Date.now() < ignoreOlder.atMs ? ignoreOlder.atMs - Date.now() : Infinity;
      const waitMs = Math.max(1, Math.min(left, untilIgnore));
      idle = await tracker.waitForQuiet(waitMs, networkQuietMs, filter());
      left = deadline - Date.now();
      if (idle || left <= 0 || untilIgnore === Infinity) break;
    }
    if (!idle) {
      return finish(
        dom.status === 'error' ? 'error' : dom.status,
        'Network did not reach idle state within timeout'
      );
    }

    // The DOM never went quiet within domTimeoutMs (animation, ticker). Don't
    // spend another full DOM wait on it once the network is idle.
    if (dom.status === 'timeout') {
      return finish('timeout', dom.warning);
    }
  }
}

/**
 * Run a navigation (goto, reload, back, forward) and wait for the new page to
 * settle under {@link NAVIGATION_STABILIZATION_POLICY}. Every navigation tool
 * goes through here, so they all settle the same way.
 *
 * The tracker is reset *before* the navigation so requests left over from the
 * old document are dropped while every request of the new document, including
 * the ones that start before `domcontentloaded`, is tracked. Stream requests
 * (media, EventSource) that started before the navigation resolved and are
 * still open `preReadyRequestGraceMs` later stop counting; everything else,
 * including a long poll made with fetch, counts until the budget.
 *
 * @param page - Puppeteer Page instance
 * @param navigate - Performs the navigation. Resolve it at `domcontentloaded`;
 *   stabilization covers the rest of the load.
 */
export async function navigateAndStabilize(
  page: Page,
  navigate: () => Promise<unknown>
): Promise<StabilizationResult> {
  const policy = NAVIGATION_STABILIZATION_POLICY;
  const tracker = ensureTracker(page);
  tracker.markNavigation();
  const sinceSeq = tracker.getRequestSeq();

  await span('action', navigate);

  const ignoreOlder =
    policy.preReadyRequestGraceMs !== undefined
      ? { seq: tracker.getRequestSeq(), atMs: Date.now() + policy.preReadyRequestGraceMs }
      : undefined;

  return span('stabilize', () => stabilizePage(page, policy, { sinceSeq, ignoreOlder }));
}

/**
 * Wait for network to become quiet (no pending requests for quietWindowMs).
 *
 * Lower-level than {@link stabilizePage}: it ignores the DOM.
 *
 * @param page - Puppeteer Page instance
 * @param timeoutMs - Maximum time to wait for network idle
 * @param quietWindowMs - Time with 0 inflight requests to consider "idle" (default: 500ms)
 * @returns Whether network became idle (false = timed out, but that's OK - never throws)
 */
export async function waitForNetworkQuiet(
  page: Page,
  timeoutMs: number,
  quietWindowMs: number = DEFAULT_QUIET_WINDOW_MS
): Promise<boolean> {
  return ensureTracker(page).waitForQuiet(timeoutMs, quietWindowMs);
}
