/**
 * Action stabilization regression tests (#117), against real Chrome.
 *
 * A click whose fetch-then-render completes well after the old 500 ms network
 * quiet window must still have its DOM change in the click's state response.
 * One variant uses a `Cache-Control: no-store` response whose body the page
 * never reads: Chrome never sends `Network.loadingFinished` for it, which used
 * to hold the network wait open until the 3 s action timeout.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { SessionController } from '../../src/session/session-controller.js';
import { navigate, findElements, click } from '../../src/tools/browser-tools.js';

const PAGE = `<!doctype html>
<html><head><title>Late render</title></head>
<body>
  <main>
    <button id="slow" type="button">Load slow</button>
    <button id="unread" type="button">Load unread</button>
    <ul id="out"></ul>
  </main>
  <script>
    const out = document.getElementById('out');
    function render(label) {
      setTimeout(() => {
        const li = document.createElement('li');
        li.textContent = label;
        out.appendChild(li);
      }, 50);
    }
    // Fetch that takes 800 ms, body read, then a delayed render.
    document.getElementById('slow').addEventListener('click', async () => {
      const res = await fetch('/api?ms=800');
      await res.json();
      render('Slow result arrived');
    });
    // no-store response whose body is never read (no loadingFinished).
    document.getElementById('unread').addEventListener('click', async () => {
      await fetch('/api?ms=700&nostore=1');
      render('Unread result arrived');
    });
  </script>
</body></html>`;

const skipIntegration = process.env.CI === 'true' && process.env.RUN_INTEGRATION !== 'true';

function firstEid(findXml: string): string {
  const match = /eid="([^"]+)"/.exec(findXml);
  if (!match) throw new Error(`No eid in find result: ${findXml}`);
  return match[1];
}

describe.skipIf(skipIntegration)('Action stabilization (Integration)', () => {
  let server: Server;
  let baseUrl: string;
  let ctx: SessionController;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/api') {
        const ms = Number(url.searchParams.get('ms')) || 0;
        setTimeout(() => {
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (url.searchParams.get('nostore') === '1') headers['cache-control'] = 'no-store';
          res.writeHead(200, headers);
          res.end(JSON.stringify({ ok: true }));
        }, ms);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    ctx = new SessionController({
      sessionId: 'action-stabilization-test',
      browserConfig: { browserMode: 'isolated', headless: true },
    });
    await ctx.ensureBrowser();
  }, 60000);

  afterAll(async () => {
    await ctx?.close();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  async function clickButton(label: string): Promise<{ xml: string; ms: number }> {
    await navigate({ url: `${baseUrl}/` }, ctx);
    const eid = firstEid(findElements({ kind: 'button', label }, ctx));
    const start = Date.now();
    const xml = await click({ eid }, ctx);
    return { xml, ms: Date.now() - start };
  }

  it('includes a fetch-then-render that finishes after the old 500 ms quiet window', async () => {
    const { xml } = await clickButton('Load slow');
    expect(xml).toContain('Slow result arrived');
  }, 20000);

  it('settles on an unread no-store response instead of waiting out the timeout', async () => {
    const { xml, ms } = await clickButton('Load unread');
    expect(xml).toContain('Unread result arrived');
    // Before #117 this click waited for the full 3 s action timeout.
    expect(ms).toBeLessThan(2500);
  }, 20000);
});
