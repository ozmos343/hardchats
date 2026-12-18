// relay/harness.js — casu-deck prompt -> 343-harness route, dec 16 2026.
// spec: laplaya-remote/docs/prompt-harness.md (api route section).
//
// public surface (api.casuconsulto.click, caddy handle /harness* ->
// this relay on 127.0.0.1:8027):
//   POST /harness/v1/chat/completions
//   GET  /harness/health
//   GET  /harness/v1/models
// nothing else: /usage and /quota stay box-local, unknown paths 404.
//
// why here: this relay already validates the passcode-session bearer
// the deck holds ([bouncer] session, same check upload-token mint
// uses), so auth is reused, not re-implemented. note authedUi() also
// accepts BOUNCER_MCP_TOKEN; that token wraps irc messages/send and
// must not spend inference quota, so this route checks the session
// itself (cookie or bearer, _lib.verifySession) plus one dedicated
// token, HARNESS_DECK_TOKEN, following the BOUNCER_MCP_TOKEN pattern
// (dedicated so revoking deck inference touches neither the ui
// session nor the daemon/mcp tokens). unauthenticated -> 401, no detail.
//
// upstream: HARNESS_UPSTREAM_URL, default http://127.0.0.1:8085 (the
// harness loopback bind). in production the harness lives on the
// cloud box while this relay lives on the ec2 api host, so the env
// points at https://cloud.casuconsulto.click/harness — a caddy leg
// on the cloud box, handle_path /harness* -> 127.0.0.1:8085, locked
// to the api host's source ip. the api route stays the only door;
// the cloud leg answers 404 to everyone else. if the harness ever
// moves onto the api host, drop the env back to the loopback default.
//
// caps (all env config, conservative defaults; this route spends
// provider quota):
//   HARNESS_MAX_BODY_BYTES   262144  request body cap -> 413
//   HARNESS_MAX_TOKENS_CAP   4096    max_tokens clamped to this
//                                    (absent -> set to the cap;
//                                    clamped -> X-Harness-Max-Tokens-Capped)
//   HARNESS_RATE_PER_MIN     6       completions/min per credential -> 429
//   HARNESS_DAILY_CAP        200     completions/day per credential -> 429
//   HARNESS_TIMEOUT_MS       180000  upstream timeout -> 504 (sized for
//                                    local-ollama cold load, per spec)
// counters are in-memory: a relay restart resets them. they are a
// spend guard, not accounting — the harness ledger is accounting.
//
// caller headers are set here, never trusted from the client:
// X-Harness-Client: casu-deck-prompt, X-Harness-User: HARNESS_USER
// (default oz; the passcode session carries no identity). deck
// routing hints are forwarded harmlessly as headers for harness-side
// routing: X-Prompt-Routing-Class (decision|chat|tool, validated,
// anything else dropped) -> X-Harness-Routing-Class, and
// X-Prompt-Local-First (true|1) -> X-Harness-Local-First: true.
//
// cors (oz approved dec 18 2026): browser toys call this route
// cross-origin, so preflight must answer without auth and actual
// responses (success AND error, so the browser can read the
// failure) carry access-control-allow-origin — for an exact
// allowlist only, no wildcard: the suno-art-dice toy origin and
// its github pages mirror. auth/caps unchanged: cors is not a
// credential, completions still require the bearer. allow-methods
// is POST, OPTIONS (the toy surface); GET health/models stay
// non-browser routes.
//
// POST /harness/auth (dec 18 2026, oz: "how do i get my bearer
// token lol" — paste-token was bad ux): the toy login. body
// {passcode} -> 200 {ok, token, exp}, the same session token
// _auth.js mints as an HttpOnly cookie, returned in the body
// because the cookie can never reach this route from a toy
// origin (host-only, Path=/api/bouncer, SameSite=Strict; harness
// is /harness on the api host). token-in-body is scoped to the
// cors allowlist origins only (other origins: 403, no oracle
// beyond that), attempts are capped with the completions caps
// (per source ip), wrong passcode is the same generic 401.
// passkey login is not wired here: the passkey routes are not
// deployed on this host yet (404 live dec 18), so there is no
// credential store this relay can verify against.
//
// errors are openai-shaped {error:{message,type,code,...}}, never
// fake success: 401 unauthorized (no detail), 413 body_too_large,
// 429 rate_cap|daily_cap naming the cap, 400 bad_request /
// streaming_not_supported (no streaming in v1), 502
// harness_unavailable, 504 harness_timeout with elapsed_ms.
// provider/harness errors pass through with their status and body;
// a non-json upstream error is wrapped with a truncated summary.
'use strict';
const crypto = require('node:crypto');
const lib = require('../api/bouncer/_lib');

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function config() {
  return {
    upstream: (process.env.HARNESS_UPSTREAM_URL || 'http://127.0.0.1:8085').replace(/\/$/, ''),
    user: process.env.HARNESS_USER || 'oz',
    maxBody: envInt('HARNESS_MAX_BODY_BYTES', 262144),
    maxTokensCap: envInt('HARNESS_MAX_TOKENS_CAP', 4096),
    ratePerMin: envInt('HARNESS_RATE_PER_MIN', 6),
    dailyCap: envInt('HARNESS_DAILY_CAP', 200),
    timeoutMs: envInt('HARNESS_TIMEOUT_MS', 180000),
  };
}

// ------------------------------------------------------------- auth ---
// returns a rate-limit key (hash of the presented credential, never
// the credential itself) or null. session cookie, session bearer,
// or the dedicated deck token.
function authKey(req) {
  const cookies = lib.parseCookies(req);
  if (lib.verifySession(cookies.bouncer_session)) {
    return 'session:' + sha256(cookies.bouncer_session);
  }
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const presented = auth.slice(7).trim();
  if (!presented) return null;
  if (lib.verifySession(presented)) return 'session:' + sha256(presented);
  const deckToken = process.env.HARNESS_DECK_TOKEN || '';
  if (deckToken && lib.timingSafeEqual(presented, deckToken)) {
    return 'deck-token';
  }
  return null;
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
}

// ------------------------------------------------------------- caps ---
const minuteHits = new Map(); // key -> [timestamps]
const dayHits = new Map();    // key -> {day, count}

function checkCaps(key, cfg, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const d = dayHits.get(key);
  if (d && d.day === day && d.count >= cfg.dailyCap) {
    return { code: 'daily_cap', limit: cfg.dailyCap, window: 'day' };
  }
  const hits = (minuteHits.get(key) || []).filter((t) => now - t < 60000);
  minuteHits.set(key, hits);
  if (hits.length >= cfg.ratePerMin) {
    return { code: 'rate_cap', limit: cfg.ratePerMin, window: 'minute' };
  }
  return null;
}

function recordDispatch(key, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const d = dayHits.get(key);
  if (!d || d.day !== day) dayHits.set(key, { day, count: 1 });
  else d.count++;
  const hits = minuteHits.get(key) || [];
  hits.push(now);
  minuteHits.set(key, hits);
}

// ------------------------------------------------------------- cors ---
const CORS_ORIGINS = new Set([
  'https://suno-art-dice.toys.casuconsulto.click',
  'https://ozmos343.github.io',
]);

// returns the allowlisted origin or null. exact match only: no
// wildcard, no suffix matching, no other origins.
function corsOrigin(req) {
  const origin = req.headers.origin;
  return origin && CORS_ORIGINS.has(origin) ? origin : null;
}

// ------------------------------------------------------------- http ---
function sendError(res, status, code, message, extra) {
  const body = JSON.stringify({
    error: Object.assign({ message, type: code, code }, extra || {}),
  });
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, maxBody) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      size += c.length;
      // over cap: stop buffering but keep draining so the 413 can
      // still be written on this socket; hard-stop a runaway body.
      if (size > maxBody) over = true;
      if (size > Math.max(maxBody * 4, 16 * 1024 * 1024)) req.destroy();
      if (!over) chunks.push(c);
    });
    req.on('end', () => {
      if (over) {
        return reject(Object.assign(new Error('body too large'), { code: 'body_too_large' }));
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function upstreamHeaders(req, cfg) {
  const headers = {
    'X-Harness-Client': 'casu-deck-prompt',
    'X-Harness-User': cfg.user,
  };
  const cls = String(req.headers['x-prompt-routing-class'] || '').toLowerCase();
  if (cls === 'decision' || cls === 'chat' || cls === 'tool') {
    headers['X-Harness-Routing-Class'] = cls;
    headers['X-Prompt-Routing-Class'] = cls;
  }
  const localFirst = String(req.headers['x-prompt-local-first'] || '').toLowerCase();
  if (localFirst === 'true' || localFirst === '1') {
    headers['X-Harness-Local-First'] = 'true';
    headers['X-Prompt-Local-First'] = 'true';
  }
  return headers;
}

async function proxy(req, res, cfg, upstreamPath, body, extraHeaders) {
  const started = Date.now();
  const timeoutMs = req.method === 'GET' ? Math.min(cfg.timeoutMs, 30000) : cfg.timeoutMs;
  let upstream;
  try {
    upstream = await fetch(cfg.upstream + upstreamPath, {
      method: req.method,
      headers: Object.assign(upstreamHeaders(req, cfg), extraHeaders || {}),
      body: body === undefined ? undefined : body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const elapsed = Date.now() - started;
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return sendError(res, 504, 'harness_timeout',
        `harness did not answer within ${timeoutMs}ms`, { elapsed_ms: elapsed });
    }
    return sendError(res, 502, 'harness_unavailable',
      'harness unreachable', { elapsed_ms: elapsed });
  }
  const text = await upstream.text();
  const elapsed = Date.now() - started;
  if (upstream.ok) {
    const headers = {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-store',
      'X-Harness-Elapsed-Ms': String(elapsed),
    };
    if (extraHeaders && extraHeaders['X-Harness-Max-Tokens-Capped']) {
      headers['X-Harness-Max-Tokens-Capped'] = extraHeaders['X-Harness-Max-Tokens-Capped'];
    }
    res.writeHead(upstream.status, headers);
    return res.end(text);
  }
  // provider/harness error: pass through status + body when it is
  // json (openai-shaped or provider state summary); wrap otherwise.
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  if (parsed && typeof parsed === 'object') {
    res.writeHead(upstream.status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Harness-Elapsed-Ms': String(elapsed),
    });
    return res.end(text);
  }
  return sendError(res, 502, 'harness_unavailable',
    `harness error ${upstream.status}: ${text.slice(0, 200)}`,
    { elapsed_ms: elapsed, upstream_status: upstream.status });
}

// ------------------------------------------------------------- route ---
const ROUTES = {
  'GET /harness/health': '/health',
  'GET /harness/v1/models': '/v1/models',
  'POST /harness/v1/chat/completions': '/v1/chat/completions',
};
const KNOWN_PATHS = new Set([
  ...Object.keys(ROUTES).map((k) => k.split(' ')[1]),
  '/harness/auth',
]);

// toy login: passcode -> session token in body (see header).
// allowlisted origins only; attempt-capped per source ip.
async function handleAuth(req, res, cfg, origin) {
  if (!origin) return sendError(res, 403, 'forbidden', 'forbidden');
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0].trim();
  const key = 'auth:' + ip;
  const cap = checkCaps(key, cfg, Date.now());
  if (cap) {
    return sendError(res, 429, cap.code,
      `${cap.code}: ${cap.limit} attempts per ${cap.window}`,
      { limit: cap.limit, window: cap.window });
  }
  recordDispatch(key, Date.now());
  let raw;
  try {
    raw = await readBody(req, 4096);
  } catch {
    return sendError(res, 400, 'bad_request', 'could not read request body');
  }
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return sendError(res, 400, 'bad_request', 'request body is not json');
  }
  if (!payload || !lib.passcodeMatches(payload.passcode)) {
    return sendError(res, 401, 'unauthorized', 'unauthorized');
  }
  const exp = Date.now() + lib.SESSION_TTL_MS;
  const token = lib.signSession(exp);
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  return res.end(JSON.stringify({ ok: true, token, exp }));
}

async function handleHarness(req, res, url) {
  const cfg = config();
  // cors headers ride every response to an allowlisted origin
  // (setHeader survives the later writeHead calls); disallowed or
  // absent origins get nothing, exactly as before.
  const origin = corsOrigin(req);
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  // preflight: no auth (browsers send it credential-free), known
  // paths only. disallowed origin still gets a bare 204 — without
  // access-control-allow-origin the browser blocks it, which is
  // the enforcement.
  if (req.method === 'OPTIONS' && KNOWN_PATHS.has(url.pathname)) {
    if (origin) {
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname === '/harness/auth') {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendError(res, 405, 'method_not_allowed', 'method not allowed');
    }
    return handleAuth(req, res, cfg, origin);
  }
  const key = authKey(req);
  if (!key) return sendError(res, 401, 'unauthorized', 'unauthorized');
  if (!KNOWN_PATHS.has(url.pathname)) {
    return sendError(res, 404, 'not_found', 'unknown harness route');
  }
  const upstreamPath = ROUTES[`${req.method} ${url.pathname}`];
  if (!upstreamPath) {
    res.setHeader('Allow', url.pathname.endsWith('completions') ? 'POST' : 'GET');
    return sendError(res, 405, 'method_not_allowed', 'method not allowed');
  }
  if (req.method === 'GET') return proxy(req, res, cfg, upstreamPath);

  // POST completions: body cap, shape, token cap, dispatch caps.
  let raw;
  try {
    raw = await readBody(req, cfg.maxBody);
  } catch (err) {
    if (err && err.code === 'body_too_large') {
      return sendError(res, 413, 'body_too_large',
        `request body exceeds ${cfg.maxBody} bytes`, { limit: cfg.maxBody });
    }
    return sendError(res, 400, 'bad_request', 'could not read request body');
  }
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return sendError(res, 400, 'bad_request', 'request body is not json');
  }
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages)) {
    return sendError(res, 400, 'bad_request', 'messages array required');
  }
  if (payload.stream) {
    return sendError(res, 400, 'streaming_not_supported',
      'streaming is not supported on this route');
  }
  const extraHeaders = { 'Content-Type': 'application/json' };
  const requested = Number(payload.max_tokens);
  if (!Number.isFinite(requested) || requested <= 0 || requested > cfg.maxTokensCap) {
    if (Number.isFinite(requested) && requested > cfg.maxTokensCap) {
      extraHeaders['X-Harness-Max-Tokens-Capped'] = String(cfg.maxTokensCap);
    }
    payload.max_tokens = cfg.maxTokensCap;
  }
  const cap = checkCaps(key, cfg, Date.now());
  if (cap) {
    return sendError(res, 429, cap.code,
      `${cap.code}: ${cap.limit} dispatches per ${cap.window}`,
      { limit: cap.limit, window: cap.window });
  }
  recordDispatch(key, Date.now());
  return proxy(req, res, cfg, upstreamPath, JSON.stringify(payload), extraHeaders);
}

module.exports = { handleHarness, config, _caps: { minuteHits, dayHits } };
