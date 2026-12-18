// POST /api/bouncer/passkey/session — adopt a bownser passkey
// session as the ui session cookie.
//
// one passkey design for irc (dec 18, 2026 audit): the credential
// registry + webauthn verifier live in bownser only
// (api.casuconsulto.click/bownser/auth/passkey/*, rp_id
// hardchats.casuconsulto.click, passkeys.json beside users.json).
// the earlier kv-backed verifier here used rp casuconsulto.click —
// a credential for one rp cannot answer the other, so that path is
// retired, not kept as a second registry.
//
// the browser runs the ceremony against bownser directly (cors
// allowlist covers this origin) and gets back the same hmac session
// token family this api signs (BOUNCER_UI_SECRET, {v:1,exp[,user]} —
// the same family _bownser-token mints in the other direction).
// that token is already a full ui bearer (authedUi accepts it), so
// adopting it as the HttpOnly cookie grants nothing new; it just
// puts the session where the rest of the ui expects it. body:
// { "token": "..." }. passcode login (/auth) is untouched.

const lib = require('./_lib');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  const token = body && typeof body.token === 'string' ? body.token : '';
  if (!lib.verifySession(token)) {
    return lib.sendError(res, 401, 'unauthorized');
  }
  res.setHeader('Set-Cookie', lib.sessionCookie(token, req));
  return lib.sendJson(res, 200, { ok: true });
};
