// POST /api/bouncer/auth — exchange the ui passcode for a session cookie.
// body: { "passcode": "..." }
// success: 200 { ok: true } + HttpOnly, SameSite=Strict cookie (Secure on https).
// failure: 401 { ok: false, error: "unauthorized" }.
// DELETE /api/bouncer/auth — log out (clears the cookie).
// the passcode is checked against BOUNCER_UI_PASSCODE_HASH (sha256 hex,
// preferred) or BOUNCER_UI_PASSCODE. the secret that signs the session is
// BOUNCER_UI_SECRET, falling back to the passcode hash, then the passcode.

const lib = require('./_lib');

module.exports = async (req, res) => {
  if (req.method === 'DELETE') {
    res.setHeader('Set-Cookie', lib.clearSessionCookie(req));
    return lib.sendJson(res, 200, { ok: true });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, DELETE');
    return lib.sendError(res, 405, 'method not allowed');
  }
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  if (!lib.passcodeMatches(body.passcode)) {
    return lib.sendError(res, 401, 'unauthorized');
  }
  const exp = Date.now() + lib.SESSION_TTL_MS;
  const token = lib.signSession(exp);
  res.setHeader('Set-Cookie', lib.sessionCookie(token, req));
  return lib.sendJson(res, 200, { ok: true, exp });
};
