/**
 * Page Network Tracker
 *
 * Tracks in-flight network requests for a page and provides a reliable
 * "network quiet" wait mechanism. Unlike Puppeteer's waitForNetworkIdle(),
 * this tracks requests triggered after page load (e.g., by user actions).
 *
 * Requests are tracked individually (keyed by their HTTPRequest), and each one
 * gets a monotonically increasing sequence number. A caller that only cares
 * about the requests an action caused takes `getRequestSeq()` before the
 * action and passes it as `sinceSeq`, so requests that were already in flight
 * (long polling, analytics beacons) don't hold the wait open.
 *
 * Uses a generation counter to safely handle navigation - late events from
 * previous documents are ignored.
 */

import type { Page, HTTPRequest, HTTPResponse } from 'puppeteer-core';

/** Default quiet window - time with 0 inflight requests to consider "idle" */
const DEFAULT_QUIET_WINDOW_MS = 500;

/**
 * Resource types whose response body is consumed (or not) by page script.
 *
 * Chrome reports `Network.loadingFinished` for these only once the body has
 * been drained. A `fetch()` whose body the page never reads, from a response
 * that is not written to the HTTP cache (`Cache-Control: no-store`), never
 * finishes, and neither does an open EventSource stream. So these settle as
 * soon as their response headers arrive. Whatever the page then does with the
 * body shows up as DOM mutations, which the DOM-quiet wait catches.
 */
const SETTLE_ON_RESPONSE_TYPES = new Set(['fetch', 'xhr', 'eventsource']);

interface QuietWaiter {
  resolve: (idle: boolean) => void;
  timeoutId: NodeJS.Timeout;
  quietTimer: NodeJS.Timeout | null;
  quietWindowMs: number;
  sinceSeq: number;
}

/** Options for {@link PageNetworkTracker.waitForQuiet}. */
export interface WaitForQuietOptions {
  /**
   * Only wait for requests started after `getRequestSeq()` returned this value.
   * Default: wait for every tracked request.
   */
  sinceSeq?: number;
}

/**
 * Tracks network requests for a single page.
 *
 * Attach to a page via `attach()`, then use `waitForQuiet()` to wait for
 * network activity to settle. Call `markNavigation()` when navigating to
 * safely reset state without race conditions.
 */
export class PageNetworkTracker {
  private page: Page | null = null;
  private generation = 0;
  private currentGeneration = 0;

  /** In-flight requests, each mapped to the sequence number it was given. */
  private inflight = new Map<HTTPRequest, number>();
  /** Sequence number of the most recently started request. */
  private requestSeq = 0;

  private waiters: QuietWaiter[] = [];

  // Event handlers (stored for cleanup via page.off())
  private onRequest: ((req: HTTPRequest) => void) | null = null;
  private onResponse: ((res: HTTPResponse) => void) | null = null;
  private onRequestFinished: ((req: HTTPRequest) => void) | null = null;
  private onRequestFailed: ((req: HTTPRequest) => void) | null = null;

  /**
   * Attach network event listeners to a page.
   *
   * Must be called before `waitForQuiet()` can be used.
   * Safe to call multiple times - will detach previous listeners first.
   */
  attach(page: Page): void {
    if (this.page) {
      this.detach();
    }

    this.page = page;
    this.generation++;
    this.currentGeneration = this.generation;
    this.inflight.clear();

    this.createAndAttachHandlers(page);
  }

  /**
   * Detach all event listeners and cleanup timers.
   *
   * Call this when the page is closed or no longer needs tracking.
   */
  detach(): void {
    if (this.page) {
      this.removeHandlers(this.page);
    }

    this.onRequest = null;
    this.onResponse = null;
    this.onRequestFinished = null;
    this.onRequestFailed = null;
    this.page = null;
    this.inflight.clear();

    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      this.clearWaiterTimers(waiter);
      waiter.resolve(false);
    }
  }

  /**
   * Mark that a navigation occurred (or is about to).
   *
   * This safely resets state by bumping the generation counter, so any
   * late events from the previous document are ignored. Use this instead
   * of directly resetting state to avoid race conditions.
   */
  markNavigation(): void {
    this.generation++;
    this.currentGeneration = this.generation;
    this.inflight.clear();

    if (this.page) {
      this.removeHandlers(this.page);
      this.createAndAttachHandlers(this.page);
    }

    this.reevaluateWaiters();
  }

  /**
   * Wait for network to become quiet (no relevant inflight requests for quietWindowMs).
   *
   * @param timeoutMs - Maximum time to wait before returning false
   * @param quietWindowMs - Time with 0 inflight requests to consider "idle"
   * @param options - Restrict the wait to requests started after a sequence number
   * @returns true if network became quiet, false if timed out (never throws)
   */
  async waitForQuiet(
    timeoutMs: number,
    quietWindowMs: number = DEFAULT_QUIET_WINDOW_MS,
    options: WaitForQuietOptions = {}
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const waiter: QuietWaiter = {
        resolve,
        quietWindowMs,
        sinceSeq: options.sinceSeq ?? Number.NEGATIVE_INFINITY,
        quietTimer: null,
        timeoutId: setTimeout(() => {
          this.removeWaiter(waiter);
          resolve(false);
        }, timeoutMs),
      };

      this.waiters.push(waiter);

      // If already idle, start the quiet timer immediately
      if (this.getInflightCount(waiter.sinceSeq) === 0) {
        this.startQuietTimer(waiter);
      }
    });
  }

  /**
   * Get the number of inflight requests.
   *
   * @param sinceSeq - Only count requests started after this sequence number
   */
  getInflightCount(sinceSeq: number = Number.NEGATIVE_INFINITY): number {
    let count = 0;
    for (const seq of this.inflight.values()) {
      if (seq > sinceSeq) count++;
    }
    return count;
  }

  /**
   * Sequence number of the most recently started request.
   *
   * Take it before an action and pass it as `sinceSeq` to consider only the
   * requests the action caused. Comparing two readings also tells whether any
   * request started in between.
   */
  getRequestSeq(): number {
    return this.requestSeq;
  }

  /**
   * Check if tracker is attached to a page.
   */
  isAttached(): boolean {
    return this.page !== null;
  }

  // --- Private methods ---

  private clearWaiterTimers(waiter: QuietWaiter): void {
    clearTimeout(waiter.timeoutId);
    if (waiter.quietTimer) {
      clearTimeout(waiter.quietTimer);
      waiter.quietTimer = null;
    }
  }

  private removeWaiter(waiter: QuietWaiter): void {
    this.clearWaiterTimers(waiter);
    const index = this.waiters.indexOf(waiter);
    if (index !== -1) {
      this.waiters.splice(index, 1);
    }
  }

  private startQuietTimer(waiter: QuietWaiter): void {
    if (waiter.quietTimer) {
      clearTimeout(waiter.quietTimer);
    }
    waiter.quietTimer = setTimeout(() => {
      waiter.quietTimer = null;
      this.removeWaiter(waiter);
      waiter.resolve(true);
    }, waiter.quietWindowMs);
  }

  /** Start or cancel each waiter's quiet timer to match the inflight set. */
  private reevaluateWaiters(): void {
    for (const waiter of this.waiters) {
      if (this.getInflightCount(waiter.sinceSeq) === 0) {
        if (!waiter.quietTimer) this.startQuietTimer(waiter);
      } else if (waiter.quietTimer) {
        clearTimeout(waiter.quietTimer);
        waiter.quietTimer = null;
      }
    }
  }

  private settle(req: HTTPRequest): void {
    if (this.inflight.delete(req)) {
      this.reevaluateWaiters();
    }
  }

  /**
   * Create and attach event handlers for the current generation.
   */
  private createAndAttachHandlers(page: Page): void {
    const gen = this.currentGeneration;

    this.onRequest = (req: HTTPRequest) => {
      if (this.currentGeneration !== gen) return;
      if (req.resourceType() === 'websocket') return;
      this.requestSeq++;
      this.inflight.set(req, this.requestSeq);
      this.reevaluateWaiters();
    };

    this.onResponse = (res: HTTPResponse) => {
      if (this.currentGeneration !== gen) return;
      const req = res.request();
      if (!SETTLE_ON_RESPONSE_TYPES.has(req.resourceType())) return;
      this.settle(req);
    };

    this.onRequestFinished = (req: HTTPRequest) => {
      if (this.currentGeneration !== gen) return;
      this.settle(req);
    };

    this.onRequestFailed = (req: HTTPRequest) => {
      if (this.currentGeneration !== gen) return;
      this.settle(req);
    };

    page.on('request', this.onRequest);
    page.on('response', this.onResponse);
    page.on('requestfinished', this.onRequestFinished);
    page.on('requestfailed', this.onRequestFailed);
  }

  /**
   * Remove event handlers from a page.
   */
  private removeHandlers(page: Page): void {
    if (this.onRequest) {
      page.off('request', this.onRequest);
    }
    if (this.onResponse) {
      page.off('response', this.onResponse);
    }
    if (this.onRequestFinished) {
      page.off('requestfinished', this.onRequestFinished);
    }
    if (this.onRequestFailed) {
      page.off('requestfailed', this.onRequestFailed);
    }
  }
}

// --- Global Registry ---

/**
 * WeakMap registry for page-scoped trackers.
 *
 * Using WeakMap keyed by Page object provides automatic cleanup when
 * the Page is garbage collected, avoiding memory leaks.
 */
const trackers = new WeakMap<Page, PageNetworkTracker>();

/**
 * Get or create a network tracker for a page.
 *
 * Note: This does NOT automatically attach the tracker.
 * Call `tracker.attach(page)` after getting the tracker.
 */
export function getOrCreateTracker(page: Page): PageNetworkTracker {
  let tracker = trackers.get(page);
  if (!tracker) {
    tracker = new PageNetworkTracker();
    trackers.set(page, tracker);
  }
  return tracker;
}

/**
 * Remove and detach the tracker for a page.
 *
 * Call this when a page is closed to ensure proper cleanup.
 */
export function removeTracker(page: Page): void {
  const tracker = trackers.get(page);
  if (tracker) {
    tracker.detach();
    trackers.delete(page);
  }
}

/**
 * Check if a page has a tracker attached.
 */
export function hasTracker(page: Page): boolean {
  return trackers.has(page);
}
