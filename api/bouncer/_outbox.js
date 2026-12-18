// GET /api/bouncer/outbox — daemon -> store. bearer <redacted>
//   ?limit=20[&pop=1][&wait=25]
// default is a peek: items are listed, NOT removed — the daemon acks them
// with POST /api/bouncer/ack after it has actually sent them to irc, so a
// daemon crash between read and send loses nothing. ?pop=1 is the
// destructive alternative for daemons that prefer at-most-once delivery.
//
// ?wait=<seconds, capped 25> long-polls (dec 18 2026, sweep item
// 8): an empty outbox holds the request until a send lands in the
// store (generation wakeup, _store.js) or the wait expires. this
// replaces the daemon's 300ms->2.5s poll ramp — the metered loop
// that burned the vercel quota dec 16 — with one held request per
// idle window and send latency at network speed. hosts without
// the direct store answer immediately; the daemon detects the
// short hold and falls back to its old cadence, so deploy order
// between relay and daemon does not matter.

const lib = require('./_lib');

const MAX_WAIT_SEC = 25;

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (!lib.requireDaemon(req, res)) return;
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');

  const q = lib.queryOf(req);
  const limitRaw = parseInt(q.limit, 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 20;
  const pop = q.pop === '1' || q.pop === 'true';
  const waitRaw = Number(q.wait);
  const waitMs = Number.isFinite(waitRaw)
    ? Math.min(Math.max(waitRaw, 0), MAX_WAIT_SEC) * 1000 : 0;

  try {
    const started = Date.now();
    let items = [];
    for (;;) {
      // generation snapshot BEFORE the read: a send landing
      // between read and wait still wakes us (generation moved).
      const gen = lib.kvGeneration('bouncer:outbox');
      let raw;
      if (pop) {
        raw = await lib.kv('LPOP', 'bouncer:outbox', String(limit));
        if (raw === null || raw === undefined) raw = [];
        if (!Array.isArray(raw)) raw = [raw];
      } else {
        raw = await lib.kv('LRANGE', 'bouncer:outbox', 0, limit - 1);
      }
      items = (raw || []).map((s) => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
      const remaining = waitMs - (Date.now() - started);
      if (items.length || remaining <= 0) break;
      const changed = await lib.kvWait('bouncer:outbox', gen, remaining);
      if (!changed) break;
    }
    return lib.sendJson(res, 200, {
      ok: true, items, count: items.length, popped: pop,
      waited_ms: Date.now() - started,
    });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
