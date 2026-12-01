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
 * Resource types whose body page script may never finish reading.
 *
 * Chrome reports `Network.loadingFinished` for these only once the body has
 * been drained. A `fetch()` whose body the page never reads, from a response
 * that is not written to the HTTP cache (`Cache-Control: no-store`), never
 * finishes. Neither does an open EventSource stream or a media element that
 * buffers only part of a file. So, once their response headers are in, these
 * count as settled when the body stalls: no `Network.dataReceived` for
 * {@link BODY_STALL_MS}. A body that is still streaming (an RSC payload, an
 * LLM chat stream, a large JSON on a slow link) keeps the request in flight,
 * and a stalled request that receives data again is in flight again.
 */
const SETTLE_ON_STALL_TYPES = new Set(['fetch', 'xhr', 'eventsource', 'media']);

/** A settle-on-stall request whose body has received no data for this long is settled (ms). */
export const BODY_STALL_MS = 100;

/**
 * Entries older than this are dropped (ms). No wait lasts longer than the
 * navigation budget (5 s), so a request this old can't be one a wait is for;
 * pruning keeps requests whose finish event never comes from piling up.
 */
export const STALE_REQUEST_MS = 10_000;

interface TrackedRequest {
  seq: number;
  startedAt: number;
  /** Headers are in and this type settles once its body stalls. */
  awaitingBody: boolean;
  /** Body stalled: not counted as in flight unless more data arrives. */
  stalled: boolean;
  stallTimer: NodeJS.Timeout | null;
}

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

/** Minimal CDP session surface used for `Network.dataReceived`. */
interface CdpEventSource {
  on(event: string, handler: (params: { requestId: string }) => void): unknown;
  off(event: string, handler: (params: { requestId: string }) => void): unknown;
}

/**
 * Puppeteer's own CDP session for the page. Network is already enabled on it
 * (Puppeteer's NetworkManager needs it), so listening costs nothing extra.
 * `_client()` is internal API; without it, settle-on-stall requests settle
 * {@link BODY_STALL_MS} after their headers.
 */
function getPageCdpSession(page: Page): CdpEventSource | null {
  const client = (page as unknown as { _client?: () => unknown })._client;
  if (typeof client !== 'function') return null;
  try {
    const session = client.call(page) as Partial<CdpEventSource> | undefined;
    return typeof session?.on === 'function' && typeof session.off === 'function'
      ? (session as CdpEventSource)
      : null;
  } catch {
    return null;
  }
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

  /** In-flight requests. */
  private inflight = new Map<HTTPRequest, TrackedRequest>();
  /** CDP requestId -> request, for `Network.dataReceived`. */
  private byId = new Map<string, HTTPRequest>();
  /** Sequence number of the most recently started request. */
  private requestSeq = 0;
  /** Bumped when a request starts or a stalled body receives data again. */
  private activitySeq = 0;

  private waiters: QuietWaiter[] = [];

  // Event handlers (stored for cleanup via page.off())
  private onRequest: ((req: HTTPRequest) => void) | null = null;
  private onResponse: ((res: HTTPResponse) => void) | null = null;
  private onRequestFinished: ((req: HTTPRequest) => void) | null = null;
  private onRequestFailed: ((req: HTTPRequest) => void) | null = null;

  private cdp: CdpEventSource | null = null;
  private readonly onDataReceived = (params: { requestId: string }): void => {
    const req = this.byId.get(params.requestId);
    if (!req) return;
    const tracked = this.inflight.get(req);
    if (!tracked?.awaitingBody) return;
    if (tracked.stalled) {
      tracked.stalled = false;
      this.activitySeq++;
      this.reevaluateWaiters();
    }
    this.armStallTimer(req, tracked);
  };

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
    this.clearInflight();

    this.createAndAttachHandlers(page);

    this.cdp = getPageCdpSession(page);
    this.cdp?.on('Network.dataReceived', this.onDataReceived);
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
    this.cdp?.off('Network.dataReceived', this.onDataReceived);
    this.cdp = null;

    this.onRequest = null;
    this.onResponse = null;
    this.onRequestFinished = null;
    this.onRequestFailed = null;
    this.page = null;
    this.clearInflight();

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
    this.clearInflight();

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
   * Get the number of inflight requests (stalled bodies excluded).
   *
   * @param sinceSeq - Only count requests started after this sequence number
   */
  getInflightCount(sinceSeq: number = Number.NEGATIVE_INFINITY): number {
    let count = 0;
    for (const tracked of this.inflight.values()) {
      if (tracked.seq > sinceSeq && !tracked.stalled) count++;
    }
    return count;
  }

  /**
   * Sequence number of the most recently started request.
   *
   * Take it before an action and pass it as `sinceSeq` to consider only the
   * requests the action caused.
   */
  getRequestSeq(): number {
    return this.requestSeq;
  }

  /**
   * Changes whenever a request starts or a stalled response body receives
   * data again. Comparing two readings tells whether there was network
   * activity in between.
   */
  getActivitySeq(): number {
    return this.activitySeq;
  }

  /**
   * Check if tracker is attached to a page.
   */
  isAttached(): boolean {
    return this.page !== null;
  }

  // --- Private methods ---

  private clearInflight(): void {
    for (const tracked of this.inflight.values()) {
      if (tracked.stallTimer) clearTimeout(tracked.stallTimer);
    }
    this.inflight.clear();
    this.byId.clear();
  }

  private pruneStale(now: number): void {
    for (const [req, tracked] of this.inflight) {
      if (now - tracked.startedAt > STALE_REQUEST_MS) this.remove(req, tracked);
    }
  }

  private remove(req: HTTPRequest, tracked: TrackedRequest): void {
    if (tracked.stallTimer) clearTimeout(tracked.stallTimer);
    this.inflight.delete(req);
    const id = requestId(req);
    if (id !== undefined && this.byId.get(id) === req) this.byId.delete(id);
  }

  private armStallTimer(req: HTTPRequest, tracked: TrackedRequest): void {
    if (tracked.stallTimer) clearTimeout(tracked.stallTimer);
    tracked.stallTimer = setTimeout(() => {
      tracked.stallTimer = null;
      if (this.inflight.get(req) !== tracked) return;
      tracked.stalled = true;
      this.reevaluateWaiters();
    }, BODY_STALL_MS);
  }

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
    const tracked = this.inflight.get(req);
    if (tracked) {
      this.remove(req, tracked);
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
      const now = Date.now();
      this.pruneStale(now);
      this.requestSeq++;
      this.activitySeq++;
      this.inflight.set(req, {
        seq: this.requestSeq,
        startedAt: now,
        awaitingBody: false,
        stalled: false,
        stallTimer: null,
      });
      const id = requestId(req);
      if (id !== undefined) this.byId.set(id, req);
      this.reevaluateWaiters();
    };

    this.onResponse = (res: HTTPResponse) => {
      if (this.currentGeneration !== gen) return;
      const req = res.request();
      if (!SETTLE_ON_STALL_TYPES.has(req.resourceType())) return;
      const tracked = this.inflight.get(req);
      if (!tracked) return;
      tracked.awaitingBody = true;
      this.armStallTimer(req, tracked);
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

/** The CDP requestId of a request (`HTTPRequest.id`), if available. */
function requestId(req: HTTPRequest): string | undefined {
  const id = (req as { id?: unknown }).id;
  return typeof id === 'string' ? id : undefined;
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
