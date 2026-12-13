// POST /api/bouncer/ack — daemon -> kv. bearer BOUNCER_API_TOKEN.
// body: { "ids": ["<outbox id>", ...] }
// removes the named items from bouncer:outbox (LREM by exact stored value).
// ids that are not in the outbox come back in `missing` — acking something
// twice is not an error, it just reports as missing the second time.

const lib = require('./_lib');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (!lib.requireDaemon(req, res)) return;
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');

  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 100) {
    return lib.sendError(res, 400, 'ids must be an array of 1-100 ids');
  }
  const wanted = new Set(body.ids.filter((id) => typeof id === 'string'));

  try {
    const raw = await lib.kv('LRANGE', 'bouncer:outbox', 0, -1);
    const commands = [];
    const acked = [];
    for (const s of raw || []) {
      let item = null;
      try { item = JSON.parse(s); } catch { continue; }
      if (item && wanted.has(item.id)) {
        commands.push(['LREM', 'bouncer:outbox', 1, s]);
        acked.push(item.id);
      }
    }
    if (commands.length) await lib.kvPipeline(commands);
    const missing = [...wanted].filter((id) => !acked.includes(id));
    return lib.sendJson(res, 200, { ok: true, acked, missing });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
