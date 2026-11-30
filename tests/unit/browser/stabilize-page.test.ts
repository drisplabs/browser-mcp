/**
 * stabilizePage / navigateAndStabilize tests (#117).
 *
 * The DOM-quiet wait is mocked; the network tracker is real, driven by the
 * mock page's request events.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Page } from 'puppeteer-core';
import { createMockPageWithEvents, type MockPageWithEvents } from '../../mocks/puppeteer.mock.js';

vi.mock('../../../src/delta/dom-stabilizer.js', () => ({
  stabilizeDom: vi.fn(),
}));

import { stabilizeDom } from '../../../src/delta/dom-stabilizer.js';
import {
  stabilizePage,
  navigateAndStabilize,
  beginStabilizationWindow,
  ACTION_STABILIZATION_POLICY,
} from '../../../src/browser/page-stabilization.js';

const stable = { status: 'stable' as const, waitTimeMs: 100, mutationCount: 0 };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('stabilizePage', () => {
  let page: MockPageWithEvents;

  beforeEach(() => {
    vi.clearAllMocks();
    page = createMockPageWithEvents();
  });

  it('costs one DOM-quiet wait when the action caused no request', async () => {
    vi.mocked(stabilizeDom).mockResolvedValue(stable);
    const since = beginStabilizationWindow(page as unknown as Page);

    const result = await stabilizePage(page as unknown as Page, ACTION_STABILIZATION_POLICY, since);

    expect(result.status).toBe('stable');
    expect(result.warning).toBeUndefined();
    expect(stabilizeDom).toHaveBeenCalledTimes(1);
    expect(stabilizeDom).toHaveBeenCalledWith(
      page,
      expect.objectContaining({ quietWindowMs: 100 })
    );
  });

  it('ignores requests that were already in flight before the action', async () => {
    vi.mocked(stabilizeDom).mockResolvedValue(stable);
    page.emitRequest(); // long poll from before the action, never finishes
    const since = beginStabilizationWindow(page as unknown as Page);

    const result = await stabilizePage(page as unknown as Page, ACTION_STABILIZATION_POLICY, since);

    expect(result.status).toBe('stable');
    expect(stabilizeDom).toHaveBeenCalledTimes(1);
  });

  it('waits for an action request, then for DOM quiet again (late render)', async () => {
    const since = beginStabilizationWindow(page as unknown as Page);
    const req = page.emitRequest({ resourceType: 'fetch' });

    let domCalls = 0;
    vi.mocked(stabilizeDom).mockImplementation(() => {
      domCalls++;
      return Promise.resolve(stable);
    });

    const promise = stabilizePage(page as unknown as Page, ACTION_STABILIZATION_POLICY, since);
    await tick();
    await tick();
    expect(domCalls).toBe(1); // first DOM wait done, now waiting on the fetch

    page.emitEvent('response', { request: () => req });

    const result = await promise;
    expect(result.status).toBe('stable');
    expect(domCalls).toBe(2); // second DOM wait catches the render
  });

  it('runs another round when a request starts and finishes during the DOM wait', async () => {
    const since = beginStabilizationWindow(page as unknown as Page);
    vi.mocked(stabilizeDom)
      .mockImplementationOnce(() => {
        const req = page.emitRequest();
        page.emitRequestFinished(req);
        return Promise.resolve(stable);
      })
      .mockResolvedValue(stable);

    const result = await stabilizePage(page as unknown as Page, ACTION_STABILIZATION_POLICY, since);

    expect(result.status).toBe('stable');
    expect(stabilizeDom).toHaveBeenCalledTimes(2);
  });

  it('returns with a warning, never throws, when the network never idles', async () => {
    vi.mocked(stabilizeDom).mockResolvedValue(stable);
    const since = beginStabilizationWindow(page as unknown as Page);
    page.emitRequest({ resourceType: 'script' });

    const result = await stabilizePage(
      page as unknown as Page,
      { timeoutMs: 50, quietWindowMs: 10, domTimeoutMs: 50 },
      since
    );

    expect(result.warning).toMatch(/Network did not reach idle/);
  });

  it('keeps waiting on the new document when the action navigated', async () => {
    vi.mocked(stabilizeDom)
      .mockResolvedValueOnce({ status: 'error', waitTimeMs: 1, warning: 'context destroyed' })
      .mockResolvedValue(stable);
    const since = beginStabilizationWindow(page as unknown as Page);

    const result = await stabilizePage(page as unknown as Page, ACTION_STABILIZATION_POLICY, since);

    expect(result.status).toBe('stable');
    expect(result.warning).toMatch(/Navigation detected/);
    expect(stabilizeDom).toHaveBeenCalledTimes(2);
  });

  it('does not spend a second DOM wait after the DOM timed out', async () => {
    const since = beginStabilizationWindow(page as unknown as Page);
    vi.mocked(stabilizeDom).mockResolvedValue({
      status: 'timeout',
      waitTimeMs: 2000,
      warning: 'still mutating',
    });

    const result = await stabilizePage(page as unknown as Page, ACTION_STABILIZATION_POLICY, since);

    expect(result.status).toBe('timeout');
    expect(stabilizeDom).toHaveBeenCalledTimes(1);
  });
});

describe('navigateAndStabilize', () => {
  it('tracks requests the new document starts before the navigation resolves', async () => {
    vi.clearAllMocks();
    const page = createMockPageWithEvents();
    vi.mocked(stabilizeDom).mockResolvedValue(stable);

    let req: unknown;
    const promise = navigateAndStabilize(page as unknown as Page, () => {
      // e.g. a script requested between commit and domcontentloaded
      req = page.emitRequest({ resourceType: 'script' });
      return Promise.resolve();
    });

    let done = false;
    void promise.then(() => (done = true));
    await tick();
    await tick();
    expect(done).toBe(false);

    page.emitRequestFinished(req as never);
    const result = await promise;
    expect(result.status).toBe('stable');
  });
});
