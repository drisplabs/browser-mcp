/**
 * Navigation Tools
 *
 * MCP tool handlers for browser navigation and session management.
 */

import {
  ClosePageInputSchema,
  NavigateInputSchema,
  GoBackInputSchema,
  GoForwardInputSchema,
  ReloadInputSchema,
} from './tool-schemas.js';
import { span, spanSync } from '../lib/bench-trace.js';
import { navigateAndStabilize } from '../browser/page-stabilization.js';
import { buildClosePageResponse, buildListPagesResponse } from './response-builder.js';
import type { ToolContext } from './tool-context.types.js';

/**
 * Navigation action types.
 */
type NavigationAction = 'back' | 'forward' | 'reload';

/**
 * Execute a navigation action with snapshot capture.
 * Consolidates goBack, goForward, and reload handlers.
 *
 * Waits for both DOM stabilization and network idle after navigation
 * to ensure the page is fully loaded before capturing snapshot.
 *
 * @param pageId - Optional page ID
 * @param action - Navigation action to execute
 * @returns State response after navigation
 */
async function executeNavigationAction(
  pageId: string | undefined,
  ctx: ToolContext,
  action: NavigationAction
): Promise<string> {
  let handle = await ctx.resolvePageOrCreate(pageId);
  const page_id = handle.page_id;
  ctx.touchPage(page_id);

  // Clear dependency tracker before navigation (old dependencies no longer valid)
  ctx.getDependencyTracker().clearPage(page_id);

  // Execute navigation and wait for the page to settle. Same policy as
  // navigate (SessionManager.navigateTo): resolve at domcontentloaded, then
  // wait for DOM quiet and the new document's requests.
  const page = handle.page;
  const options = { waitUntil: 'domcontentloaded' } as const;
  await navigateAndStabilize(page, async () => {
    switch (action) {
      case 'back':
        await page.goBack(options);
        break;
      case 'forward':
        await page.goForward(options);
        break;
      case 'reload':
        await page.reload(options);
        break;
    }
  });

  // Re-inject observation accumulator (new document context after navigation)
  await ctx.getObservationAccumulator().inject(page);

  // Auto-capture snapshot after navigation (already stabilized: skip the settle)
  const captureResult = await ctx.captureSnapshotWithRecovery(handle, page_id, { settled: true });
  handle = captureResult.handle;
  const snapshot = captureResult.snapshot;
  ctx.getSnapshotStore().store(page_id, snapshot);

  // Return XML state response (trimmed for navigation snapshots)
  const stateManager = ctx.getStateManager(page_id);
  return stateManager.generateResponse(snapshot, { trimRegions: true });
}

/**
 * List all open browser pages with their metadata.
 *
 * Syncs with browser context to ensure all tabs are registered,
 * including tabs opened externally or after reconnection.
 *
 * @returns XML result with page list
 */
export async function listPages(
  rawInput: unknown,
  ctx: ToolContext
): Promise<import('./tool-schemas.js').ListPagesOutput> {
  // Sync to pick up any unregistered browser tabs
  const pages = await span('sync', () => ctx.syncPages());
  const pageInfos = await span('titles', () =>
    Promise.all(
      pages.map(async (h) => {
        const liveUrl = h.page.url?.() ?? h.url ?? '';
        let liveTitle = h.title ?? '';

        if (typeof h.page.title === 'function') {
          try {
            liveTitle = await h.page.title();
          } catch {
            // Ignore pages that cannot expose title in the current state.
          }
        }

        h.url = liveUrl;
        h.title = liveTitle;

        return {
          page_id: h.page_id,
          url: liveUrl,
          title: liveTitle,
        };
      })
    )
  );
  return spanSync('response', () => buildListPagesResponse(pageInfos));
}

/**
 * Close a specific page.
 *
 * @param rawInput - Close options (will be validated)
 * @returns Close result
 */
export async function closePage(
  rawInput: unknown,
  ctx: ToolContext
): Promise<import('./tool-schemas.js').ClosePageOutput> {
  const input = ClosePageInputSchema.parse(rawInput);

  await span('close', () => ctx.closePage(input.page_id));
  spanSync('cleanup', () => {
    ctx.getSnapshotStore().removeByPageId(input.page_id);
    ctx.removeStateManager(input.page_id);
    ctx.getDependencyTracker().clearPage(input.page_id);
  });

  return spanSync('response', () => buildClosePageResponse(input.page_id));
}

/**
 * Navigate to a URL.
 *
 * @param rawInput - Navigation options (will be validated)
 * @returns Navigation result with snapshot data
 */
export async function navigate(
  rawInput: unknown,
  ctx: ToolContext
): Promise<import('./tool-schemas.js').NavigateOutput> {
  const input = NavigateInputSchema.parse(rawInput);

  let handle = await ctx.resolvePageOrCreate(input.page_id);
  const page_id = handle.page_id;
  ctx.touchPage(page_id);

  // Clear dependency tracker before navigation (old dependencies no longer valid)
  ctx.getDependencyTracker().clearPage(page_id);

  await ctx.navigateTo(page_id, input.url);

  // Auto-capture snapshot after navigation
  // navigateTo already stabilized the page: skip the pre-snapshot settle
  const captureResult = await ctx.captureSnapshotWithRecovery(handle, page_id, { settled: true });
  handle = captureResult.handle;
  const snapshot = captureResult.snapshot;
  ctx.getSnapshotStore().store(page_id, snapshot);

  // Return XML state response directly (trimmed for navigation snapshots)
  const stateManager = ctx.getStateManager(page_id);
  return stateManager.generateResponse(snapshot, { trimRegions: true });
}

/**
 * Go back in browser history.
 */
export async function goBack(
  rawInput: unknown,
  ctx: ToolContext
): Promise<import('./tool-schemas.js').GoBackOutput> {
  const input = GoBackInputSchema.parse(rawInput);
  return executeNavigationAction(input.page_id, ctx, 'back');
}

/**
 * Go forward in browser history.
 */
export async function goForward(
  rawInput: unknown,
  ctx: ToolContext
): Promise<import('./tool-schemas.js').GoForwardOutput> {
  const input = GoForwardInputSchema.parse(rawInput);
  return executeNavigationAction(input.page_id, ctx, 'forward');
}

/**
 * Reload the current page.
 */
export async function reload(
  rawInput: unknown,
  ctx: ToolContext
): Promise<import('./tool-schemas.js').ReloadOutput> {
  const input = ReloadInputSchema.parse(rawInput);
  return executeNavigationAction(input.page_id, ctx, 'reload');
}
