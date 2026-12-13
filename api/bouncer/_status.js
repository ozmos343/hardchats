// GET /api/bouncer/status — ui -> kv. session cookie (or bearer session).
// the cheap poll: channel list + daemon heartbeat state without the message
// log. the ui uses /messages for data and this only when it wants a status
// refresh on its own; /messages already includes the same status object.

const lib = require('./_lib');

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (!lib.requireUi(req, res)) return;
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  try {
    const [channels, statusRaw] = await lib.kvPipeline([
      ['SMEMBERS', 'bouncer:channels'],
      ['GET', 'bouncer:status'],
    ]);
    return lib.sendJson(res, 200, {
      ok: true,
      channels: (channels || []).sort(),
      status: lib.statusOf(statusRaw),
    });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
