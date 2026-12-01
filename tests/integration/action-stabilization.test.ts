/**
 * Action stabilization regression tests (#117), against real Chrome, through
 * the navigate / find / click / type tool handlers.
 *
 * Each test pins a case where returning too early would leave the action's
 * effect out of its state response, or where waiting too long was the bug:
 * - an unread `Cache-Control: no-store` fetch, for which Chrome never sends
 *   `Network.loadingFinished`. Before #117 the click waited out the full 3 s
 *   action timeout (this test fails on the old code on timing);
 * - a fetch-then-render that finishes after the old 500 ms quiet window;
 * - a typeahead whose request is debounced by 300 ms after the last keystroke;
 * - a streamed response body that renders only after its last chunk;
 * - a long poll opened before DOMContentLoaded, which must not hold navigate
 *   for the whole navigation budget.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { SessionController } from '../../src/session/session-controller.js';
import { navigate, findElements, click, type } from '../../src/tools/browser-tools.js';

const ACTIONS_PAGE = `<!doctype html>
<html><head><title>Late render</title></head>
<body>
  <main>
    <button id="slow" type="button">Load slow</button>
    <button id="unread" type="button">Load unread</button>
    <button id="stream" type="button">Load stream</button>
    <label for="q">Search people</label>
    <input id="q" type="text" autocomplete="off" />
    <ul id="suggestions" role="listbox" aria-label="Suggestions"></ul>
    <ul id="out"></ul>
  </main>
  <script>
    const out = document.getElementById('out');
    function render(label, delayMs) {
      setTimeout(() => {
        const li = document.createElement('li');
        li.textContent = label;
        out.appendChild(li);
      }, delayMs);
    }
    // Fetch that takes 800 ms, body read, then a delayed render.
    document.getElementById('slow').addEventListener('click', async () => {
      const res = await fetch('/api?ms=800');
      await res.json();
      render('Slow result arrived', 50);
    });
    // no-store response whose body is never read (no loadingFinished).
    document.getElementById('unread').addEventListener('click', async () => {
      await fetch('/api?ms=200&nostore=1');
      render('Unread result arrived', 50);
    });
    // Streamed body: renders only once the last chunk is in.
    document.getElementById('stream').addEventListener('click', async () => {
      const res = await fetch('/stream');
      const text = await res.text();
      render('Stream complete with ' + text.split('|').filter(Boolean).length + ' chunks', 0);
    });
    // Typeahead: request debounced 300 ms after the last keystroke.
    let debounce;
    document.getElementById('q').addEventListener('input', (e) => {
      clearTimeout(debounce);
      const q = e.target.value;
      debounce = setTimeout(async () => {
        const res = await fetch('/api?ms=100&nostore=1');
        await res.json();
        const list = document.getElementById('suggestions');
        list.innerHTML = '';
        const li = document.createElement('li');
        li.setAttribute('role', 'option');
        li.textContent = 'Suggestion for ' + q;
        list.appendChild(li);
      }, 300);
    });
  </script>
</body></html>`;

const LONG_POLL_PAGE = `<!doctype html>
<html><head><title>Long poll</title>
  <script>fetch('/hang').catch(() => {});</script>
</head>
<body><main><h1>Live feed</h1><p id="ready">Feed ready</p></main></body></html>`;

const STREAM_CHUNKS = 8;
const STREAM_GAP_MS = 60;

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
  const hanging: ServerResponse[] = [];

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
      if (url.pathname === '/stream') {
        res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
        let sent = 0;
        const timer = setInterval(() => {
          sent++;
          res.write(`chunk${sent}|`);
          if (sent === STREAM_CHUNKS) {
            clearInterval(timer);
            res.end();
          }
        }, STREAM_GAP_MS);
        return;
      }
      if (url.pathname === '/hang') {
        hanging.push(res); // never answered
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(url.pathname === '/longpoll.html' ? LONG_POLL_PAGE : ACTIONS_PAGE);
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
    for (const res of hanging) res.destroy();
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
    const start = Date.now();
    const result = await fn();
    return { result, ms: Date.now() - start };
  }

  async function clickButton(label: string): Promise<{ result: string; ms: number }> {
    await navigate({ url: `${baseUrl}/` }, ctx);
    const eid = firstEid(findElements({ kind: 'button', label }, ctx));
    return timed(() => click({ eid }, ctx));
  }

  it('settles on an unread no-store response instead of waiting out the timeout', async () => {
    const { result, ms } = await clickButton('Load unread');
    expect(result).toContain('Unread result arrived');
    // Before #117: the tracker never saw this request finish, so the click
    // took the full 3000 ms action timeout plus the snapshot.
    expect(ms).toBeLessThan(1500);
  }, 20000);

  it('includes a fetch-then-render that finishes after the old 500 ms quiet window', async () => {
    const { result } = await clickButton('Load slow');
    expect(result).toContain('Slow result arrived');
  }, 20000);

  it('waits for a streamed body that renders after its last chunk', async () => {
    const { result } = await clickButton('Load stream');
    expect(result).toContain(`Stream complete with ${STREAM_CHUNKS} chunks`);
  }, 20000);

  it('type: includes a typeahead whose request is debounced 300 ms', async () => {
    await navigate({ url: `${baseUrl}/` }, ctx);
    const eid = firstEid(findElements({ kind: 'textbox', label: 'Search people' }, ctx));
    const { result } = await timed(() => type({ eid, text: 'ada' }, ctx));
    expect(result).toContain('Suggestion for ada');
  }, 20000);

  it('navigate: a long poll opened before DOMContentLoaded does not hold it for 5 s', async () => {
    const { result, ms } = await timed(() => navigate({ url: `${baseUrl}/longpoll.html` }, ctx));
    expect(result).toContain('title="Long poll"');
    expect(ms).toBeLessThan(3000);
  }, 20000);
});
