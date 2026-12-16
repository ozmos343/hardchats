// GET /api/bouncer/bownser-token — f24 transport handoff.
// the ui session (HttpOnly cookie, SameSite=Strict, this origin)
// exchanges for a bownser api session token: same signing secret
// family (BOUNCER_UI_SECRET), same {v:1,exp} hmac shape the
// daemon verifies (f20). the token lives in page memory only —
// bearer for reads on api.casuconsulto.click, ws subprotocol for
// the socket, never in a url, never in client code. no secret
// material crosses: this mints a session, it does not reveal
// the signing secret or the passcode hash.

const lib = require('./_lib');

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (!lib.requireUi(req, res)) return;
  const exp = Date.now() + lib.SESSION_TTL_MS;
  return lib.sendJson(res, 200, {
    ok: true,
    token: lib.signSession(exp),
    exp,
    apiBase: 'https://api.casuconsulto.click/bownser',
    wsUrl: 'wss://api.casuconsulto.click/bownser/ws',
  });
};
