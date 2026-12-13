// GET /api/bouncer/upload-token — mint a short-lived upload token for the
// up-service (POST https://up.casuconsulto.click/upload, multipart
// {file, token}). ui session only: the token is a capability, and only a
// logged-in ui session may mint one. the token format is the up-service's
// contract, not ours: compact json {"exp": <unix seconds, now + 600>},
// base64url, no padding, hmac-sha256 over the payload with the shared
// secret UPLOAD_TOKEN_SECRET (same secret lives in /srv/projects/up/up.env
// on the box). the service verifies the signature and the expiry itself
// and answers 401 to a bad or expired token; a describe failure there
// never fails the upload, it just returns description null. if the secret
// is not set here, mint nothing — 503, not a token signed with nothing.

const crypto = require('crypto');
const lib = require('./_lib');

const UPLOAD_URL = 'https://up.casuconsulto.click/upload';
const TOKEN_TTL_S = 600;

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (!lib.requireUi(req, res)) return;
  const secret = process.env.UPLOAD_TOKEN_SECRET || '';
  if (!secret) return lib.sendError(res, 503, 'upload token secret not configured');
  const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_S;
  const payload = Buffer.from(JSON.stringify({ exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return lib.sendJson(res, 200, { ok: true, token: `${payload}.${sig}`, uploadUrl: UPLOAD_URL, expiresIn: TOKEN_TTL_S });
};
