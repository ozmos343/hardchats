// GET /api/bouncer/push/config — public. the VAPID public key is public
// by design: the browser needs it to subscribe, and it identifies nothing
// about the server. returns { ok, configured, vapidPublicKey }.
const lib = require('./_lib');
const push = require('./_push');

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return lib.sendError(res, 405, 'method not allowed');
  }
  const cfg = push.vapidConfig();
  return lib.sendJson(res, 200, {
    ok: true,
    configured: push.vapidConfigured(),
    vapidPublicKey: cfg.publicKey || null,
  });
};
