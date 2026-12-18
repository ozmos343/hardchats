// relay/server.js — hardchats box relay, dec 16 2026 (vercel exit).
// plain node >=18, zero deps. dispatches /api/bouncer/* to the
// existing api/bouncer/router.js handlers UNCHANGED, and serves
// the static ui from HARDCHATS_ROOT when asked (caddy file_server
// covers static on cloudzy; the ec2 api-host instance only ever
// receives /api/bouncer/* from caddy).
//
// kv: vercel kv / upstash free tier exhausted its 500k request
// quota dec 16 (the daemon poll loop burned it), so the relay
// carries a local upstash-rest-compatible pipeline endpoint at
// /kv/pipeline backed by a json file (HARDCHATS_KV_FILE). point
// KV_REST_API_URL=http://127.0.0.1:<port>/kv and KV_REST_API_TOKEN
// at a local random token; handlers cannot tell the difference.
// command set is exactly what the handlers use: GET SET GETDEL SADD
// SREM SMEMBERS LRANGE RPUSH LTRIM LLEN LPOP LREM DEL SCAN (SET
// honors EX/PX, lazily expired on read — passkey challenges rely on
// both). store file
// format matches the dec 16 snapshot: {key: {type, value}} with
// type string|set|list. writes are tmp+rename, debounced 250ms;
// a crash loses at most the debounce window of rollback-transport
// state (history/outbox rebuild from daemon/archive; push subs
// are the only irreplaceable rows and they change rarely).
//
// env: HARDCHATS_ROOT, HARDCHATS_LISTEN (default 127.0.0.1:8027),
// HARDCHATS_KV_FILE, plus the handler env names (see _lib.js,
// _push.js, _archive.js, _upload-token.js). caddy terminates tls
// in front; this binds loopback only.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(process.env.HARDCHATS_ROOT || path.join(__dirname, '..'));
const [HOST, PORT] = (process.env.HARDCHATS_LISTEN || '127.0.0.1:8027').split(':');
const KV_FILE = process.env.HARDCHATS_KV_FILE || '';
const router = require(path.join(ROOT, 'api', 'bouncer', 'router.js'));
// casu-deck prompt -> 343-harness (dec 16 2026): /harness/* lives in
// this relay because it already validates the passcode session the
// deck holds. see relay/harness.js.
const { handleHarness } = require(path.join(__dirname, 'harness.js'));

// public url -> router route, mirroring hardchats/vercel.json rewrites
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
  '/api/bouncer/passkey/register-options': ['passkey-register-options'],
  '/api/bouncer/passkey/register': ['passkey-register'],
  '/api/bouncer/passkey/login-options': ['passkey-login-options'],
  '/api/bouncer/passkey/login': ['passkey-login'],
  '/api/bouncer/passkey/status': ['passkey-status'],
};

// ---------------------------------------------------------------- kv shim
let store = {};
if (KV_FILE && fs.existsSync(KV_FILE)) {
  store = JSON.parse(fs.readFileSync(KV_FILE, 'utf8'));
}
let saveTimer = null;
function scheduleSave() {
  if (!KV_FILE || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = KV_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(tmp, KV_FILE);
  }, 250);
}
function entry(key, type) {
  let e = store[key];
  if (!e) {
    e = { type, value: type === 'string' ? null : [] };
    store[key] = e;
  }
  return e;
}
function rangeOf(list, start, stop) {
  const n = list.length;
  let a = Number(start); let b = Number(stop);
  if (a < 0) a = Math.max(n + a, 0);
  if (b < 0) b = n + b;
  if (b >= n) b = n - 1;
  if (a > b || a >= n) return [];
  return list.slice(a, b + 1);
}
// a string entry that has not passed its SET EX/PX expiry; an
// expired one is deleted on the spot (lazy expiry — no sweeper,
// challenges are the only expiring keys and they are read once).
function liveString(key) {
  const e = store[key];
  if (!e || e.type !== 'string') return null;
  if (e.exp && e.exp <= Date.now()) {
    delete store[key];
    scheduleSave();
    return null;
  }
  return e;
}
function kvCommand(cmd) {
  const [name, ...args] = cmd.map((a) => (typeof a === 'string' ? a : String(a)));
  const key = args[0];
  switch (name.toUpperCase()) {
    case 'PING': return 'PONG';
    case 'GET': {
      const e = liveString(key);
      return e ? e.value : null;
    }
    case 'GETDEL': {
      const e = liveString(key);
      if (!e) return null;
      delete store[key];
      scheduleSave();
      return e.value;
    }
    case 'SET': {
      const e = { type: 'string', value: args[1] };
      for (let i = 2; i < args.length - 1; i++) {
        const opt = args[i].toUpperCase();
        if (opt === 'EX') e.exp = Date.now() + Number(args[i + 1]) * 1000;
        else if (opt === 'PX') e.exp = Date.now() + Number(args[i + 1]);
      }
      store[key] = e;
      scheduleSave();
      return 'OK';
    }
    case 'DEL': {
      let n = 0;
      for (const k of args) if (delete store[k]) n++;
      if (n) scheduleSave();
      return n;
    }
    case 'SADD': {
      const e = entry(key, 'set');
      let n = 0;
      for (const v of args.slice(1)) if (!e.value.includes(v)) { e.value.push(v); n++; }
      if (n) scheduleSave();
      return n;
    }
    case 'SREM': {
      const e = store[key];
      if (!e) return 0;
      const before = e.value.length;
      e.value = e.value.filter((v) => !args.slice(1).includes(v));
      if (e.value.length !== before) scheduleSave();
      return before - e.value.length;
    }
    case 'SMEMBERS': {
      const e = store[key];
      return e && e.type === 'set' ? [...e.value] : [];
    }
    case 'RPUSH': {
      const e = entry(key, 'list');
      e.value.push(...args.slice(1));
      scheduleSave();
      return e.value.length;
    }
    case 'LRANGE': {
      const e = store[key];
      return e && e.type === 'list' ? rangeOf(e.value, args[1], args[2]) : [];
    }
    case 'LLEN': {
      const e = store[key];
      return e && e.type === 'list' ? e.value.length : 0;
    }
    case 'LTRIM': {
      const e = store[key];
      if (e && e.type === 'list') { e.value = rangeOf(e.value, args[1], args[2]); scheduleSave(); }
      return 'OK';
    }
    case 'LPOP': {
      const e = store[key];
      if (!e || e.type !== 'list' || e.value.length === 0) return args[1] !== undefined ? [] : null;
      if (args[1] === undefined) { const v = e.value.shift(); scheduleSave(); return v; }
      const out = e.value.splice(0, Number(args[1]));
      scheduleSave();
      return out;
    }
    case 'LREM': {
      const e = store[key];
      if (!e || e.type !== 'list') return 0;
      const count = Number(args[1]); const val = args[2];
      let removed = 0;
      if (count >= 0) {
        const limit = count === 0 ? Infinity : count;
        e.value = e.value.filter((v) => {
          if (v === val && removed < limit) { removed++; return false; }
          return true;
        });
      } else {
        const limit = -count;
        const kept = [];
        for (let i = e.value.length - 1; i >= 0; i--) {
          if (e.value[i] === val && removed < limit) { removed++; continue; }
          kept.unshift(e.value[i]);
        }
        e.value = kept;
      }
      if (removed) scheduleSave();
      return removed;
    }
    case 'SCAN': {
      // single-shot scan: cursor always completes. MATCH glob only.
      let pattern = '*';
      for (let i = 1; i < args.length - 1; i++) {
        if (args[i].toUpperCase() === 'MATCH') pattern = args[i + 1];
      }
      const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      return ['0', Object.keys(store).filter((k) => re.test(k))];
    }
    default:
      throw new Error('unsupported kv command ' + name);
  }
}
function handleKv(req, res) {
  const token = process.env.KV_REST_API_TOKEN || '';
  if (!token || (req.headers.authorization || '') !== 'Bearer ' + token) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'unauthorized' }));
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    try {
      const commands = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const out = commands.map((cmd) => {
        try { return { result: kvCommand(cmd) }; }
        catch (e) { return { error: String(e && e.message || e) }; }
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad pipeline body' }));
    }
  });
}

// ---------------------------------------------------------------- http
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
const DENY = [/^\/api\//, /^\/relay\//, /^\/tests\//, /^\/middleware\.js$/, /^\/vercel\.json$/,
  /^\/package\.json$/, /^\/\.git/, /^\/\.vercel/, /\.py$/, /\.md$/];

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
  if (url.pathname === '/kv/pipeline' && req.method === 'POST') return handleKv(req, res);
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
    ' kv=' + (KV_FILE || 'none') + ' keys=' + Object.keys(store).length);
});
