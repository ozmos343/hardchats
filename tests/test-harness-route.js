// harness route checks (dec 16 2026): auth (session bearer + dedicated
// deck token, mcp token refused), caps, caller/routing headers, error
// shapes, no /usage exposure. stub upstream, no network beyond loopback.
// run: node tests/test-harness-route.js
'use strict';
const assert = require('node:assert');
const http = require('node:http');

process.env.BOUNCER_UI_SECRET = 'test-secret';
process.env.HARNESS_DECK_TOKEN = 'deck-test-token';
process.env.BOUNCER_MCP_TOKEN = 'mcp-test-token';
process.env.HARNESS_RATE_PER_MIN = '3';
process.env.HARNESS_DAILY_CAP = '100';
process.env.HARNESS_MAX_TOKENS_CAP = '64';
process.env.HARNESS_MAX_BODY_BYTES = '1024';

const lib = require('../api/bouncer/_lib');
const { handleHarness } = require('../relay/harness');

let lastUpstream = null;
let upstreamMode = 'ok';
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    lastUpstream = { method: req.method, url: req.url, headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8') };
    if (upstreamMode === 'provider-error') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'all providers cooling', type: 'provider_error', code: 'providers_exhausted' } }));
    }
    if (upstreamMode === 'hang') return; // never answers
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok' }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
    return res.end(JSON.stringify({ id: 'chatcmpl-1', model: 'm1',
      choices: [{ message: { role: 'assistant', content: 'hi' } }],
      usage: { total_tokens: 3 } }));
  });
});

function call(server, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port,
      method, path, headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  process.env.HARNESS_UPSTREAM_URL = `http://127.0.0.1:${upstream.address().port}`;
  const server = http.createServer((req, res) =>
    handleHarness(req, res, new URL(req.url, 'http://localhost')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  const session = lib.signSession(Date.now() + 60000);
  const asSession = { Authorization: `Bearer ${session}` };
  const asDeck = { Authorization: 'Bearer deck-test-token' };
  const completion = JSON.stringify({ model: 'm1', max_tokens: 8,
    messages: [{ role: 'user', content: 'hi' }] });

  // unauthed + wrong token + mcp token: 401, no detail
  for (const h of [{}, { Authorization: 'Bearer nope' },
                   { Authorization: 'Bearer mcp-test-token' }]) {
    const r = await call(server, 'GET', '/harness/health', h);
    assert.strictEqual(r.status, 401);
    assert.strictEqual(JSON.parse(r.body).error.code, 'unauthorized');
  }
  // authed health + models, both credential kinds
  let r = await call(server, 'GET', '/harness/health', asSession);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastUpstream.url, '/health');
  assert.strictEqual(lastUpstream.headers['x-harness-client'], 'casu-deck-prompt');
  assert.strictEqual(lastUpstream.headers['x-harness-user'], 'oz');
  r = await call(server, 'GET', '/harness/v1/models', asDeck);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastUpstream.url, '/v1/models');
  // /usage not exposed
  r = await call(server, 'GET', '/harness/usage', asDeck);
  assert.strictEqual(r.status, 404);
  r = await call(server, 'GET', '/harness/v1/chat/completions', asDeck);
  assert.strictEqual(r.status, 405);
  // completion: routing headers forwarded, client caller headers overridden
  r = await call(server, 'POST', '/harness/v1/chat/completions',
    Object.assign({ 'Content-Type': 'application/json',
      'X-Prompt-Routing-Class': 'decision', 'X-Prompt-Local-First': 'true',
      'X-Harness-Client': 'spoofed', 'X-Harness-User': 'spoofed' }, asSession),
    completion);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastUpstream.headers['x-harness-client'], 'casu-deck-prompt');
  assert.strictEqual(lastUpstream.headers['x-harness-user'], 'oz');
  assert.strictEqual(lastUpstream.headers['x-harness-routing-class'], 'decision');
  assert.strictEqual(lastUpstream.headers['x-harness-local-first'], 'true');
  assert.strictEqual(JSON.parse(lastUpstream.body).max_tokens, 8);
  // invalid routing class dropped; max_tokens clamped + named
  r = await call(server, 'POST', '/harness/v1/chat/completions',
    Object.assign({ 'X-Prompt-Routing-Class': 'bogus' }, asSession),
    JSON.stringify({ max_tokens: 99999, messages: [{ role: 'user', content: 'x' }] }));
  assert.strictEqual(r.status, 200);
  assert.strictEqual(lastUpstream.headers['x-harness-routing-class'], undefined);
  assert.strictEqual(JSON.parse(lastUpstream.body).max_tokens, 64);
  assert.strictEqual(r.headers['x-harness-max-tokens-capped'], '64');
  // streaming refused honestly; body cap; bad json
  r = await call(server, 'POST', '/harness/v1/chat/completions', asDeck,
    JSON.stringify({ stream: true, messages: [] }));
  assert.strictEqual(r.status, 400);
  assert.strictEqual(JSON.parse(r.body).error.code, 'streaming_not_supported');
  r = await call(server, 'POST', '/harness/v1/chat/completions', asDeck,
    JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(2000) }] }));
  assert.strictEqual(r.status, 413);
  r = await call(server, 'POST', '/harness/v1/chat/completions', asDeck, 'not json');
  assert.strictEqual(r.status, 400);
  // rate cap: session already used 2, one more ok, next 429 naming cap
  r = await call(server, 'POST', '/harness/v1/chat/completions', asSession, completion);
  assert.strictEqual(r.status, 200);
  r = await call(server, 'POST', '/harness/v1/chat/completions', asSession, completion);
  assert.strictEqual(r.status, 429);
  assert.strictEqual(JSON.parse(r.body).error.code, 'rate_cap');
  // provider error passes through
  upstreamMode = 'provider-error';
  r = await call(server, 'POST', '/harness/v1/chat/completions', asDeck, completion);
  assert.strictEqual(r.status, 503);
  assert.strictEqual(JSON.parse(r.body).error.code, 'providers_exhausted');
  upstreamMode = 'ok';
  // cors (dec 18 2026): exact allowlist, preflight without auth,
  // headers on success + error, auth unchanged.
  for (const origin of ['https://suno-art-dice.toys.casuconsulto.click',
                        'https://ozmos343.github.io']) {
    r = await call(server, 'OPTIONS', '/harness/v1/chat/completions',
      { Origin: origin, 'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type' });
    assert.strictEqual(r.status, 204);
    assert.strictEqual(r.headers['access-control-allow-origin'], origin);
    assert.strictEqual(r.headers['access-control-allow-methods'], 'POST, OPTIONS');
    assert.strictEqual(r.headers['access-control-allow-headers'],
      'authorization, content-type');
  }
  // disallowed origin: preflight gets no acao, actual gets none either
  r = await call(server, 'OPTIONS', '/harness/v1/chat/completions',
    { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' });
  assert.strictEqual(r.headers['access-control-allow-origin'], undefined);
  r = await call(server, 'POST', '/harness/v1/chat/completions',
    { Origin: 'https://evil.example' }, completion);
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.headers['access-control-allow-origin'], undefined);
  // allowlisted origin, no/invalid token: still 401, but readable
  for (const h of [{}, { Authorization: 'Bearer nope' }]) {
    r = await call(server, 'POST', '/harness/v1/chat/completions',
      Object.assign({ Origin: 'https://ozmos343.github.io' }, h), completion);
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.headers['access-control-allow-origin'],
      'https://ozmos343.github.io');
  }
  // allowlisted origin, valid token: success carries acao
  r = await call(server, 'POST', '/harness/v1/chat/completions',
    Object.assign({ Origin: 'https://suno-art-dice.toys.casuconsulto.click',
      'Content-Type': 'application/json' }, asDeck), completion);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['access-control-allow-origin'],
    'https://suno-art-dice.toys.casuconsulto.click');
  // no origin header: unchanged, no cors headers
  r = await call(server, 'GET', '/harness/health', asDeck);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['access-control-allow-origin'], undefined);
  // toy login: POST /harness/auth (dec 18 2026). passcode env set
  // here, not at top, so earlier checks run exactly as before.
  process.env.BOUNCER_UI_PASSCODE = 'test-passcode-123';
  const toyOrigin = { Origin: 'https://suno-art-dice.toys.casuconsulto.click',
    'Content-Type': 'application/json' };
  // preflight answers without auth, allowlisted origin only
  r = await call(server, 'OPTIONS', '/harness/auth',
    { Origin: toyOrigin.Origin, 'Access-Control-Request-Method': 'POST' });
  assert.strictEqual(r.status, 204);
  assert.strictEqual(r.headers['access-control-allow-origin'], toyOrigin.Origin);
  // no / disallowed origin: 403, token never leaves the allowlist
  for (const h of [{ 'Content-Type': 'application/json' },
                   { Origin: 'https://evil.example', 'Content-Type': 'application/json' }]) {
    r = await call(server, 'POST', '/harness/auth', h,
      JSON.stringify({ passcode: 'test-passcode-123' }));
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.headers['access-control-allow-origin'], undefined);
  }
  // wrong passcode: generic 401, readable cross-origin
  r = await call(server, 'POST', '/harness/auth', toyOrigin,
    JSON.stringify({ passcode: 'wrong' }));
  assert.strictEqual(r.status, 401);
  assert.strictEqual(JSON.parse(r.body).error.code, 'unauthorized');
  assert.strictEqual(r.headers['access-control-allow-origin'], toyOrigin.Origin);
  // right passcode: session token in body, verifies, works as bearer
  r = await call(server, 'POST', '/harness/auth', toyOrigin,
    JSON.stringify({ passcode: 'test-passcode-123' }));
  assert.strictEqual(r.status, 200);
  const login = JSON.parse(r.body);
  assert.strictEqual(login.ok, true);
  assert.ok(login.exp > Date.now());
  assert.ok(lib.verifySession(login.token));
  r = await call(server, 'GET', '/harness/health',
    { Authorization: `Bearer ${login.token}` });
  assert.strictEqual(r.status, 200);
  delete process.env.BOUNCER_UI_PASSCODE;
  // timeout -> 504 with elapsed
  process.env.HARNESS_TIMEOUT_MS = '300';
  upstreamMode = 'hang';
  r = await call(server, 'POST', '/harness/v1/chat/completions', asDeck, completion);
  assert.strictEqual(r.status, 504);
  assert.strictEqual(JSON.parse(r.body).error.code, 'harness_timeout');
  assert.ok(JSON.parse(r.body).error.elapsed_ms >= 250);
  upstreamMode = 'ok';
  delete process.env.HARNESS_TIMEOUT_MS;
  // unreachable -> 502
  process.env.HARNESS_UPSTREAM_URL = 'http://127.0.0.1:1';
  r = await call(server, 'GET', '/harness/health', asDeck);
  assert.strictEqual(r.status, 502);
  assert.strictEqual(JSON.parse(r.body).error.code, 'harness_unavailable');

  server.close();
  upstream.close();
  console.log('harness route: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
