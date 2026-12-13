// POST /api/bouncer/push/subscribe — ui -> kv. session cookie (or bearer
// session). body is the PushSubscription JSON straight from
// pushManager.subscribe(): { endpoint, keys: { p256dh, auth } }.
// stored in the bouncer:push:subs set; re-subscribing the same endpoint is
// a no-op (a set, not a list).
const lib = require('./_lib');
const push = require('./_push');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (!lib.requireUi(req, res)) return;
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  if (!push.vapidConfigured()) return lib.sendError(res, 503, 'push not configured');

  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  if (!push.validSubscription(body)) return lib.sendError(res, 400, 'invalid subscription');
  try {
    await push.addSubscription(body);
    const subs = await push.listSubscriptions();
    return lib.sendJson(res, 200, { ok: true, subscriptions: subs.length });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
