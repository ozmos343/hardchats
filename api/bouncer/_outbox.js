// GET /api/bouncer/outbox — daemon -> kv. bearer BOUNCER_API_TOKEN.
//   ?limit=20[&pop=1]
// default is a peek: items are listed, NOT removed — the daemon acks them
// with POST /api/bouncer/ack after it has actually sent them to irc, so a
// daemon crash between read and send loses nothing. ?pop=1 is the
// destructive alternative for daemons that prefer at-most-once delivery.

const lib = require('./_lib');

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

  try {
    let raw;
    if (pop) {
      raw = await lib.kv('LPOP', 'bouncer:outbox', String(limit));
      if (raw === null || raw === undefined) raw = [];
      if (!Array.isArray(raw)) raw = [raw];
    } else {
      raw = await lib.kv('LRANGE', 'bouncer:outbox', 0, limit - 1);
    }
    const items = (raw || []).map((s) => { try { return JSON.parse(s); } catch { return null; } }).filter(Boolean);
    return lib.sendJson(res, 200, { ok: true, items, count: items.length, popped: pop });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
