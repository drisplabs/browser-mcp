/**
 * Static fixture server for the benchmark.
 *
 * Serves bench/fixtures/*.html on an ephemeral 127.0.0.1 port, plus
 * `/api/delay?ms=N`, which answers after N ms (capped at 5000) so scenarios can
 * exercise the network-idle wait. Records the first User-Agent it sees so the
 * results can say which Chrome produced them.
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url));

const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json' };

/**
 * @returns {Promise<{ baseUrl: string, userAgent: () => string | undefined, close: () => Promise<void> }>}
 */
export async function startFixtureServer() {
  let userAgent;

  const server = createServer(async (req, res) => {
    userAgent ??= req.headers['user-agent'];
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/api/delay') {
      const ms = Math.min(Number(url.searchParams.get('ms')) || 0, 5000);
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ms }));
      }, ms);
      return;
    }

    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    const rel = normalize(url.pathname).replace(/^([/\\])+/, '');
    if (rel.includes('..')) {
      res.writeHead(400);
      res.end();
      return;
    }

    try {
      const body = await readFile(join(FIXTURE_DIR, rel || 'simple.html'));
      res.writeHead(200, {
        'content-type': TYPES[extname(rel)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    userAgent: () => userAgent,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
