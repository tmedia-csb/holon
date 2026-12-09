// Holon as one Node process: the app's pages from dist/, the API, and the tool server, with the data in a
// folder on disk. Build first (npm run build), then start it (npm start).
//
//   PORT              the port to listen on (3000)
//   FACET_DATA_DIR    where the data lives (./data). Back this folder up; it is the whole workspace.
//
// Run one copy against a data folder. Writes are safe within one process, not across several.
// Put it behind a reverse proxy that terminates HTTPS; the proxy's X-Forwarded-Proto header is honored.
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createHandler } from './standalone';

const root = process.cwd();
const dist = path.join(root, 'dist');
const port = Number(process.env.PORT || 3000);
const handle = createHandler({
  dataDir: path.resolve(root, process.env.FACET_DATA_DIR || 'data'),
  local: false,
  env: process.env,
});

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  'X-Frame-Options': 'DENY',
};

const shell = await readFile(path.join(dist, 'index.html'), 'utf8').catch(() => {
  throw new Error('dist/index.html is missing. Run npm run build first.');
});

const site = new Hono();

site.use('*', async (c, next) => {
  await next();
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(k, v);
});

// The API and the tool server. Behind a proxy that terminates HTTPS, the request arrives as http; the
// tool server calls the API at the request's own origin, so the scheme the client used is restored first.
site.all('*', async (c, next) => {
  let req = c.req.raw;
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (proto === 'https' || proto === 'http') {
    const url = new URL(req.url);
    if (url.protocol !== `${proto}:`) {
      url.protocol = `${proto}:`;
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
      req = new Request(url, { method: req.method, headers: req.headers, body });
    }
  }
  const res = await handle(req);
  return res ?? next();
});

site.use('/assets/*', async (c, next) => {
  await next();
  if (c.res.status === 200) c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
});
site.use('*', serveStatic({ root: path.relative(root, dist) || '.' }));

// A single-page app: every other path gets the app shell.
site.get('*', (c) => c.html(shell));

serve({ fetch: site.fetch, port }, () => console.log(`Holon is running on http://localhost:${port}`));
