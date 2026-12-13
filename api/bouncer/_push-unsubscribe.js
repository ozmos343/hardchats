// POST /api/bouncer/push/unsubscribe — ui -> kv. session cookie (or bearer
// session). body: { endpoint }. removes every stored subscription with
// that endpoint. the browser also unsubscribes locally first; this is the
// server side of the same action, so a stale subscription can't keep
// receiving pushes after the user turned them off.
const lib = require('./_lib');
const push = require('./_push');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (!lib.requireUi(req, res)) return;
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');

  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  if (typeof body.endpoint !== 'string' || !body.endpoint) {
    return lib.sendError(res, 400, 'endpoint is required');
  }
  try {
    const removed = await push.removeSubscriptionByEndpoint(body.endpoint);
    return lib.sendJson(res, 200, { ok: true, removed });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
