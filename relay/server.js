// relay/server.js — hardchats box relay, dec 16 2026 (vercel exit);
// dec 18 2026 (sweep item 8): loopback kv shim retired.
// plain node >=18, zero deps. dispatches /api/bouncer/* to the
// api/bouncer/router.js handlers and serves the static ui from
// HARDCHATS_ROOT when asked (caddy file_server covers static on
// cloudzy; the ec2 api-host instance only ever receives
// /api/bouncer/* from caddy).
//
// storage: handlers use the direct sqlite store
// (api/bouncer/_store.js) in-process when HARDCHATS_DB_FILE is
// set — no /kv/pipeline endpoint, no json whole-file rewrite.
// first open imports the legacy HARDCHATS_KV_FILE json once and
// leaves it as the pre-migration backup; rollback is export +
// unset + previous relay (see _store.js header).
//
// env: HARDCHATS_ROOT, HARDCHATS_LISTEN (default 127.0.0.1:8027),
// HARDCHATS_DB_FILE, HARDCHATS_KV_FILE (legacy import source),
// plus the handler env names (see _lib.js, _push.js,
// _archive.js, _upload-token.js). caddy terminates tls in
// front; this binds loopback only.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(process.env.HARDCHATS_ROOT || path.join(__dirname, '..'));
const [HOST, PORT] = (process.env.HARDCHATS_LISTEN || '127.0.0.1:8027').split(':');
const router = require(path.join(ROOT, 'api', 'bouncer', 'router.js'));
// casu-deck prompt -> 343-harness (dec 16 2026): /harness/* lives in
// this relay because it already validates the passcode session the
// deck holds. see relay/harness.js.
const { handleHarness } = require(path.join(__dirname, 'harness.js'));

// public url -> router route (canonical route table;
// vercel.json/middleware.js retired dec 18 2026)
const ROUTES = {
  '/api/bouncer/users': ['messages', { users: '1' }],
  '/api/bouncer/ingest': ['ingest'],
  '/api/bouncer/messages': ['messages'],
  '/api/bouncer/send': ['send'],
  '/api/bouncer/outbox': ['outbox'],
  '/api/bouncer/ack': ['ack'],
  '/api/bouncer/auth': ['auth'],
  '/api/bouncer/status': ['status'],
  '/api/bouncer/upload-token': ['upload-token'],
  '/api/bouncer/archive': ['archive'],
  '/api/bouncer/prune': ['prune'],
  '/api/bouncer/push/config': ['push-config'],
  '/api/bouncer/push/subscribe': ['push-subscribe'],
  '/api/bouncer/push/unsubscribe': ['push-unsubscribe'],
  '/api/bouncer/bownser-token': ['bownser-token'],
  '/api/bouncer/passkey/session': ['passkey-session'],
};

// ---------------------------------------------------------------- http
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
const DENY = [/^\/api\//, /^\/relay\//, /^\/tests\//,
  /^\/package\.json$/, /^\/\.git/, /\.py$/, /\.md$/];

function shimRes(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => {
    if (!res.headersSent) res.writeHead(res.statusCode || 200);
    res.end(JSON.stringify(obj));
    return res;
  };
  res.send = (body) => {
    if (!res.headersSent) res.writeHead(res.statusCode || 200);
    res.end(body);
    return res;
  };
  return res;
}

async function handleApi(req, res, url) {
  const hit = ROUTES[url.pathname];
  if (!hit) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: false, error: 'unknown bouncer route' }));
  }
  const [route, extra] = hit;
  req.query = Object.fromEntries(url.searchParams);
  req.query.route = route;
  if (extra) Object.assign(req.query, extra);
  try {
    await router(req, shimRes(res));
  } catch (err) {
    console.error('bouncer handler error', route, err && err.message);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    }
    if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: 'internal error' }));
  }
}

function handleStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  if (DENY.some((re) => re.test(pathname))) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('not found');
  }
  const file = path.join(ROOT, pathname);
  if (!file.startsWith(ROOT + path.sep)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('not found');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    }
    const etag = '"' + st.size + '-' + Math.floor(st.mtimeMs) + '"';
    let cache = 'public, max-age=0, must-revalidate';
    if (pathname.startsWith('/fonts/')) cache = 'public, max-age=604800, stale-while-revalidate=86400';
    if (pathname === '/sw.js') cache = 'no-store';
    const headers = {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': cache, ETag: etag,
      'Last-Modified': st.mtime.toUTCString(),
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
  if (url.pathname === '/harness' || url.pathname.startsWith('/harness/')) {
    return handleHarness(req, res, url).catch((err) => {
      console.error('harness handler error', err && err.message);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: { message: 'internal error', type: 'internal_error', code: 'internal_error' } }));
      }
    });
  }
  if (url.pathname === '/api/bouncer/.deploy-token' && req.method === 'GET') {
    // deployment-driver proof nonce (public, grants nothing): the
    // driver writes <remote_dir>/.deploy-token and fetches it back
    // through this route to call a service deploy successful.
    return fs.readFile(path.join(ROOT, '.deploy-token'), 'utf8', (err, text) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
        return res.end('not found');
      }
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end(text);
    });
  }
  if (url.pathname.startsWith('/api/bouncer/') || url.pathname === '/api/bouncer') {
    return handleApi(req, res, url);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    return res.end('method not allowed');
  }
  return handleStatic(req, res, url);
});

server.listen(Number(PORT), HOST, () => {
  console.log('hardchats relay on http://' + HOST + ':' + PORT + ' root=' + ROOT +
    ' store=' + (process.env.HARDCHATS_DB_FILE ? 'sqlite' : 'kv-rest-fallback'));
});
