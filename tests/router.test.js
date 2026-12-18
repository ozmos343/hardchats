// router consolidation checks (dec 11, 2026; relay table dec 18):
// every public url routed, dispatch reaches the real handler, unknown routes
// 404. run: node --test tests/router.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const API_DIR = path.join(ROOT, 'api/bouncer');
const ROUTES = [['ack', '/api/bouncer/ack'], ['archive', '/api/bouncer/archive'], ['bownser-token', '/api/bouncer/bownser-token'], ['auth', '/api/bouncer/auth'], ['ingest', '/api/bouncer/ingest'], ['messages', '/api/bouncer/messages'], ['outbox', '/api/bouncer/outbox'], ['prune', '/api/bouncer/prune'], ['send', '/api/bouncer/send'], ['status', '/api/bouncer/status'], ['upload-token', '/api/bouncer/upload-token'], ['push-config', '/api/bouncer/push/config'], ['push-subscribe', '/api/bouncer/push/subscribe'], ['push-unsubscribe', '/api/bouncer/push/unsubscribe'], ['passkey-session', '/api/bouncer/passkey/session']]; // [route, public url]
const router = require(path.join(API_DIR, 'router.js'));

function mockRes() {
  return {
    headers: {}, body: '', statusCode: 0,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
    json(o) { this.body = JSON.stringify(o); return this; },
  };
}

test('only router.js is a function (handlers are _-prefixed)', () => {
  const fns = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith('.js') && !e.name.startsWith('_'))
        fns.push(path.relative(API_DIR, path.join(dir, e.name)));
    }
  })(API_DIR);
  assert.deepStrictEqual(fns, ['router.js']);
});

test('relay route table maps every public url to its route', () => {
  // dec 18 2026 (sweep item 8): vercel.json + middleware.js
  // retired; relay/server.js ROUTES is the canonical table.
  const relay = fs.readFileSync(path.join(ROOT, 'relay', 'server.js'), 'utf8');
  for (const [route, url] of ROUTES)
    assert.ok(relay.includes("'" + url + "': ['" + route + "'"), url);
  assert.ok(!fs.existsSync(path.join(ROOT, 'vercel.json')), 'vercel.json gone');
  assert.ok(!fs.existsSync(path.join(ROOT, 'middleware.js')), 'middleware.js gone');
});

test('unknown route 404s', async () => {
  const res = mockRes();
  await router({ method: 'GET', url: '/x?route=nope',
    query: { route: 'nope' }, headers: {} }, res);
  assert.strictEqual(res.statusCode, 404);
});

test('known route reaches its handler (status -> 401)', async () => {
  const res = mockRes();
  await router({ method: 'GET',
    url: '/x?route=status&seed=42&slug=test',
    query: { route: 'status', seed: '42', slug: 'test' },
    headers: { host: 'example.test' } }, res);
  assert.strictEqual(res.statusCode, 401);
});
