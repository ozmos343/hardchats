// api/bouncer/_passkey.js — webauthn passkey login, server half.
// zero dependencies: the cbor decoder and cose->jwk conversion below
// are hand-written, verification is node crypto, storage is the same
// kv() the rest of the bouncer uses. the passcode flow in _auth.js
// stays as the fallback; a passkey login mints the exact same
// session cookie, so nothing downstream can tell them apart.
//
// routes (router.js dispatches all five here by ?route=passkey-*):
//   POST /api/bouncer/passkey/register-options  (ui session)
//   POST /api/bouncer/passkey/register          (ui session)
//   POST /api/bouncer/passkey/login-options     (no auth)
//   POST /api/bouncer/passkey/login             (no auth)
//   GET  /api/bouncer/passkey/status            (ui session)
//
// env: PASSKEY_RP_ID — relying party id, default casuconsulto.click.
// the registrable domain on purpose: one credential then works on
// hardchats.casuconsulto.click and the preview subdomain alike,
// which a host-scoped rp id would not allow.
//
// storage:
//   bouncer:passkey:challenge:<id>  json {challenge,purpose,exp},
//     EX 300, consumed with GETDEL so a challenge is single-use
//     even when the attempt it was minted for fails verification.
//   bouncer:passkey:credentials     json array of
//     {id,jwk,alg,signCount,created,label} — public keys only,
//     deduped by credential id. read-modify-write; one user, and
//     the only writers are register (ui-authed) and the signCount
//     bump on login, so the race window is not worth a lock.
//
// attestation: conveyance 'none' is requested and attStmt is not
// verified whatever fmt comes back. registration already requires
// a live ui session, so attestation would only prove the
// authenticator's model — not needed to trust a key oz enrolled
// while logged in. possession is proven at every login instead.

const crypto = require('crypto');
const lib = require('./_lib');

const CHALLENGE_TTL_S = 300;
const CREDENTIALS_KEY = 'bouncer:passkey:credentials';
const ALGS = [-7, -8, -257]; // ES256, EdDSA, RS256 — in preference order

function rpId() {
  return process.env.PASSKEY_RP_ID || 'casuconsulto.click';
}

// exact origins only, plus loopback for local dev. a credential
// bound to rp casuconsulto.click could in principle be presented
// from any subdomain, so the origin check is what keeps some other
// *.casuconsulto.click page from driving a login ceremony.
const ALLOWED_ORIGINS = new Set([
  'https://hardchats.casuconsulto.click',
  'https://hardchats.preview.casuconsulto.click',
  'https://casuconsulto.click',
]);
function originAllowed(origin) {
  if (typeof origin !== 'string') return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

// ------------------------------------------------------------ b64url ---

const B64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}
// strict decode: Buffer.from(x, 'base64url') silently skips junk
// characters, which would let two different strings name the same
// credential. anything malformed is null, never a best effort.
function fromB64url(s) {
  if (typeof s !== 'string' || !s || !B64URL_RE.test(s)) return null;
  if (s.replace(/=+$/, '').length % 4 === 1) return null;
  return Buffer.from(s, 'base64url');
}

// --------------------------------------------------------------- cbor ---
// minimal decoder for the shapes webauthn actually sends: unsigned /
// negative ints, byte + text strings, arrays, maps, tags (skipped),
// true/false/null, floats. definite and indefinite lengths, bounds
// checked throughout, depth capped — the input is attacker-shaped
// on the login route, so every length is checked against what is
// actually left in the buffer before anything is allocated.

const CBOR_MAX_DEPTH = 32;

function decodeCborAt(buf, offset, depth) {
  if (depth > CBOR_MAX_DEPTH) throw new Error('cbor: nesting too deep');
  if (offset >= buf.length) throw new Error('cbor: truncated');
  const first = buf[offset];
  const major = first >> 5;
  const ai = first & 0x1f;
  let pos = offset + 1;

  // argument: the integer payload / length that follows the head byte
  let arg = null;
  if (ai < 24) arg = ai;
  else if (ai === 24) { need(buf, pos, 1); arg = buf[pos]; pos += 1; }
  else if (ai === 25 && major !== 7) { need(buf, pos, 2); arg = buf.readUInt16BE(pos); pos += 2; }
  else if (ai === 26 && major !== 7) { need(buf, pos, 4); arg = buf.readUInt32BE(pos); pos += 4; }
  else if (ai === 27 && major !== 7) {
    need(buf, pos, 8);
    const big = buf.readBigUInt64BE(pos); pos += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('cbor: integer too large');
    arg = Number(big);
  } else if (ai !== 31 && major !== 7) {
    throw new Error('cbor: reserved additional info');
  }

  switch (major) {
    case 0: return [arg, pos];
    case 1: return [-1 - arg, pos];
    case 2:
    case 3: {
      let bytes;
      if (ai === 31) { // indefinite: definite chunks of the same major till break
        const chunks = [];
        while (true) {
          if (pos >= buf.length) throw new Error('cbor: truncated');
          if (buf[pos] === 0xff) { pos += 1; break; }
          if ((buf[pos] >> 5) !== major || (buf[pos] & 0x1f) === 31)
            throw new Error('cbor: bad indefinite chunk');
          const [chunk, next] = decodeCborAt(buf, pos, depth + 1);
          chunks.push(major === 2 ? chunk : Buffer.from(chunk, 'utf8'));
          pos = next;
        }
        bytes = Buffer.concat(chunks);
      } else {
        need(buf, pos, arg);
        bytes = buf.subarray(pos, pos + arg);
        pos += arg;
      }
      return [major === 2 ? Buffer.from(bytes) : bytes.toString('utf8'), pos];
    }
    case 4: {
      const out = [];
      if (ai === 31) {
        while (true) {
          if (pos >= buf.length) throw new Error('cbor: truncated');
          if (buf[pos] === 0xff) { pos += 1; break; }
          const [v, next] = decodeCborAt(buf, pos, depth + 1);
          out.push(v); pos = next;
        }
      } else {
        if (arg > buf.length - pos) throw new Error('cbor: array longer than input');
        for (let i = 0; i < arg; i++) {
          const [v, next] = decodeCborAt(buf, pos, depth + 1);
          out.push(v); pos = next;
        }
      }
      return [out, pos];
    }
    case 5: {
      const out = new Map();
      const pair = () => {
        const [k, afterK] = decodeCborAt(buf, pos, depth + 1);
        const [v, afterV] = decodeCborAt(buf, afterK, depth + 1);
        out.set(k, v); pos = afterV;
      };
      if (ai === 31) {
        while (true) {
          if (pos >= buf.length) throw new Error('cbor: truncated');
          if (buf[pos] === 0xff) { pos += 1; break; }
          pair();
        }
      } else {
        if (arg * 2 > buf.length - pos) throw new Error('cbor: map longer than input');
        for (let i = 0; i < arg; i++) pair();
      }
      return [out, pos];
    }
    case 6: // tag: value is whatever follows, tag number dropped
      return decodeCborAt(buf, pos, depth + 1);
    case 7: {
      if (ai === 20) return [false, pos];
      if (ai === 21) return [true, pos];
      if (ai === 22) return [null, pos];
      if (ai === 23) return [undefined, pos];
      if (ai === 25) { need(buf, pos, 2); return [float16(buf.readUInt16BE(pos)), pos + 2]; }
      if (ai === 26) { need(buf, pos, 4); return [buf.readFloatBE(pos), pos + 4]; }
      if (ai === 27) { need(buf, pos, 8); return [buf.readDoubleBE(pos), pos + 8]; }
      if (ai === 24) { need(buf, pos, 1); return [buf[pos], pos + 1]; } // simple value
      throw new Error('cbor: unsupported simple value');
    }
    default:
      throw new Error('cbor: unreachable');
  }
}
function need(buf, pos, n) {
  if (pos + n > buf.length) throw new Error('cbor: truncated');
}
function float16(h) {
  const sign = (h >> 15) & 1 ? -1 : 1;
  const exp = (h >> 10) & 0x1f;
  const frac = h & 0x3ff;
  if (exp === 0) return sign * (frac / 1024) * 2 ** -14;
  if (exp === 31) return frac ? NaN : sign * Infinity;
  return sign * (1 + frac / 1024) * 2 ** (exp - 15);
}
// whole-buffer decode: trailing bytes are an error here (the
// authData cose key is the one place trailing bytes are legal —
// extensions follow it — and that call site uses decodeCborAt).
function decodeCbor(buf) {
  const [value, next] = decodeCborAt(buf, 0, 0);
  if (next !== buf.length) throw new Error('cbor: trailing bytes');
  return value;
}

// ------------------------------------------------------- cose -> jwk ---
// cose key map: 1=kty, 3=alg, then per-kty labels.
//   EC2 (kty 2, alg -7):  -1=crv (1=P-256), -2=x, -3=y
//   OKP (kty 1, alg -8):  -1=crv (6=Ed25519), -2=x
//   RSA (kty 3, alg -257): -1=n, -2=e
// alg and kty must agree and coordinate lengths must be exact, so a
// stored jwk is always one crypto.verify can use as-is.
function coseToJwk(cose) {
  if (!(cose instanceof Map)) throw new Error('cose key is not a map');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const bytes = (label, len) => {
    const v = cose.get(label);
    if (!Buffer.isBuffer(v) || (len && v.length !== len) || (!len && v.length === 0))
      throw new Error('cose key: bad field ' + label);
    return v;
  };
  let jwk;
  if (kty === 2 && alg === -7) {
    if (cose.get(-1) !== 1) throw new Error('cose key: ec curve is not P-256');
    jwk = { kty: 'EC', crv: 'P-256', x: b64url(bytes(-2, 32)), y: b64url(bytes(-3, 32)) };
  } else if (kty === 1 && alg === -8) {
    if (cose.get(-1) !== 6) throw new Error('cose key: okp curve is not Ed25519');
    jwk = { kty: 'OKP', crv: 'Ed25519', x: b64url(bytes(-2, 32)) };
  } else if (kty === 3 && alg === -257) {
    const n = bytes(-1);
    if (n.length < 128) throw new Error('cose key: rsa modulus too small');
    jwk = { kty: 'RSA', n: b64url(n), e: b64url(bytes(-2)) };
  } else {
    throw new Error('cose key: unsupported kty/alg ' + kty + '/' + alg);
  }
  // importing proves the point is on the curve / the key is sane,
  // so a malformed key fails at registration, not at every login.
  crypto.createPublicKey({ key: jwk, format: 'jwk' });
  return { jwk, alg };
}

// ---------------------------------------------------------- authData ---
// rpIdHash(32) flags(1) signCount(4) [attested credential data]
// flags: UP 0x01, UV 0x04, BE 0x08, BS 0x10, AT 0x40, ED 0x80.
function parseAuthData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) throw new Error('authData too short');
  const flags = buf[32];
  const out = {
    rpIdHash: buf.subarray(0, 32),
    flags,
    userPresent: Boolean(flags & 0x01),
    userVerified: Boolean(flags & 0x04),
    signCount: buf.readUInt32BE(33),
    credentialId: null,
    coseKey: null,
  };
  if (flags & 0x40) { // AT: aaguid(16) credIdLen(2) credId coseKey
    if (buf.length < 55) throw new Error('authData attested data truncated');
    const credIdLen = buf.readUInt16BE(53);
    if (credIdLen === 0 || 55 + credIdLen > buf.length)
      throw new Error('authData credential id truncated');
    out.credentialId = Buffer.from(buf.subarray(55, 55 + credIdLen));
    const [cose] = decodeCborAt(buf, 55 + credIdLen, 0);
    out.coseKey = cose;
  }
  return out;
}

function checkAuthData(auth, rp) {
  const want = crypto.createHash('sha256').update(rp).digest();
  if (!crypto.timingSafeEqual(auth.rpIdHash, want))
    throw new Error('rp id hash mismatch');
  // userVerification 'required' was requested in both ceremonies,
  // so UP alone (a mere touch, no pin/biometric) is not enough.
  if (!auth.userPresent) throw new Error('user not present');
  if (!auth.userVerified) throw new Error('user not verified');
}

function checkClientData(clientDataJSON, wantType, wantChallenge) {
  let data;
  try { data = JSON.parse(clientDataJSON.toString('utf8')); }
  catch { throw new Error('clientDataJSON is not json'); }
  if (!data || data.type !== wantType) throw new Error('clientData type mismatch');
  if (typeof data.challenge !== 'string' ||
      !lib.timingSafeEqual(data.challenge, wantChallenge))
    throw new Error('challenge mismatch');
  if (!originAllowed(data.origin)) throw new Error('origin not allowed');
  if (data.crossOrigin) throw new Error('cross-origin ceremony not allowed');
  return data;
}

// pure verification, no kv — the handlers below are thin shells
// over these, and the tests drive them with a fixture authenticator.
function verifyAttestation({ attestationObject, clientDataJSON, challenge, rp }) {
  checkClientData(clientDataJSON, 'webauthn.create', challenge);
  const att = decodeCbor(attestationObject);
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData')))
    throw new Error('attestationObject has no authData');
  const auth = parseAuthData(att.get('authData'));
  checkAuthData(auth, rp);
  if (!auth.credentialId || !auth.coseKey)
    throw new Error('attestation carries no credential data');
  const { jwk, alg } = coseToJwk(auth.coseKey);
  return { credentialId: auth.credentialId, jwk, alg, signCount: auth.signCount };
}

function verifyAssertion({ authenticatorData, clientDataJSON, signature, challenge, credential, rp }) {
  checkClientData(clientDataJSON, 'webauthn.get', challenge);
  const auth = parseAuthData(authenticatorData);
  checkAuthData(auth, rp);
  // signature covers authData || sha256(clientDataJSON), raw bytes.
  const signed = Buffer.concat([
    authenticatorData,
    crypto.createHash('sha256').update(clientDataJSON).digest(),
  ]);
  const key = crypto.createPublicKey({ key: credential.jwk, format: 'jwk' });
  let ok = false;
  try {
    if (credential.alg === -7)
      ok = crypto.verify('sha256', signed, { key, dsaEncoding: 'der' }, signature);
    else if (credential.alg === -8)
      ok = crypto.verify(null, signed, key, signature);
    else if (credential.alg === -257)
      ok = crypto.verify('sha256', signed,
        { key, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
  } catch { ok = false; }
  if (!ok) throw new Error('signature verification failed');
  // synced passkeys report 0 forever; a real counter must strictly
  // increase. either side nonzero and no increase = possible clone.
  const stored = credential.signCount || 0;
  if ((auth.signCount > 0 || stored > 0) && auth.signCount <= stored)
    throw new Error('signCount did not increase');
  return { signCount: auth.signCount };
}

// ---------------------------------------------------------- challenges ---

function mintChallenge(purpose) {
  return {
    id: b64url(crypto.randomBytes(16)),
    challenge: b64url(crypto.randomBytes(32)),
    purpose,
    exp: Date.now() + CHALLENGE_TTL_S * 1000,
  };
}
function challengeKey(id) {
  return 'bouncer:passkey:challenge:' + id;
}
// raw kv value -> the record, or null for missing/malformed/wrong
// purpose/expired. expiry is checked here as well as by the kv EX,
// so a store that ignores EX (the relay shim, historically) still
// cannot resurrect a stale challenge.
function validateChallengeRecord(raw, purpose, now) {
  let rec = null;
  try { rec = raw ? JSON.parse(raw) : null; } catch { return null; }
  if (!rec || rec.purpose !== purpose) return null;
  if (typeof rec.challenge !== 'string' || !rec.challenge) return null;
  if (typeof rec.exp !== 'number' || rec.exp <= (now || Date.now())) return null;
  return rec;
}
async function storeChallenge(rec) {
  await lib.kv('SET', challengeKey(rec.id),
    JSON.stringify({ challenge: rec.challenge, purpose: rec.purpose, exp: rec.exp }),
    'EX', CHALLENGE_TTL_S);
}
// GETDEL: read and delete in one command, so the challenge is gone
// whether verification then passes or fails — no replay, no retry
// against the same challenge with a tweaked assertion.
async function consumeChallenge(id, purpose) {
  if (typeof id !== 'string' || !id || id.length > 128) return null;
  const raw = await lib.kv('GETDEL', challengeKey(id));
  return validateChallengeRecord(raw, purpose);
}

// --------------------------------------------------------- credentials ---

async function loadCredentials() {
  const raw = await lib.kv('GET', CREDENTIALS_KEY);
  if (!raw) return [];
  let list;
  try { list = JSON.parse(raw); } catch { list = null; }
  // corrupted storage fails closed (502 at the handler), never as
  // "no credentials" — silently treating it as empty would let a
  // re-registration overwrite whatever was there.
  if (!Array.isArray(list)) throw Object.assign(new Error('credentials store corrupted'), { status: 502 });
  return list.filter((c) => c && typeof c.id === 'string' && c.jwk && ALGS.includes(c.alg));
}
async function saveCredentials(list) {
  await lib.kv('SET', CREDENTIALS_KEY, JSON.stringify(list));
}
function credentialDescriptor(c) {
  return { type: 'public-key', id: c.id };
}

// ------------------------------------------------------------ handlers ---

async function registerOptions(req, res) {
  if (!lib.requireUi(req, res)) return;
  const credentials = await loadCredentials();
  const rec = mintChallenge('register');
  await storeChallenge(rec);
  return lib.sendJson(res, 200, {
    ok: true,
    challenge_id: rec.id,
    publicKey: {
      challenge: rec.challenge,
      rp: { id: rpId(), name: 'hardchats' },
      user: { id: b64url('oz'), name: 'oz', displayName: 'oz' },
      pubKeyCredParams: ALGS.map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      attestation: 'none',
      timeout: 120000,
      excludeCredentials: credentials.map(credentialDescriptor),
    },
  });
}

async function register(req, res) {
  if (!lib.requireUi(req, res)) return;
  const body = await lib.readJson(req);
  const cred = body && body.credential;
  const attestationObject = cred && cred.response && fromB64url(cred.response.attestationObject);
  const clientDataJSON = cred && cred.response && fromB64url(cred.response.clientDataJSON);
  const presentedId = cred && fromB64url(cred.id);
  if (!attestationObject || !clientDataJSON || !presentedId)
    return lib.sendError(res, 400, 'malformed credential');
  const rec = await consumeChallenge(body.challenge_id, 'register');
  if (!rec) return lib.sendError(res, 400, 'challenge expired or already used');
  let verified;
  try {
    verified = verifyAttestation({
      attestationObject, clientDataJSON, challenge: rec.challenge, rp: rpId(),
    });
  } catch (e) {
    // registration is ui-authed, so the reason is safe to surface —
    // and oz debugging a real authenticator needs it.
    return lib.sendError(res, 400, e.message);
  }
  if (!verified.credentialId.equals(presentedId))
    return lib.sendError(res, 400, 'credential id mismatch');
  const id = b64url(verified.credentialId);
  const label = typeof body.label === 'string' ? body.label.trim().slice(0, 64) : '';
  const credentials = await loadCredentials();
  const existing = credentials.find((c) => c.id === id);
  const entry = {
    id,
    jwk: verified.jwk,
    alg: verified.alg,
    signCount: verified.signCount,
    created: existing ? existing.created : Date.now(),
    label: label || (existing ? existing.label || '' : ''),
  };
  const next = existing
    ? credentials.map((c) => (c.id === id ? entry : c))
    : [...credentials, entry];
  await saveCredentials(next);
  return lib.sendJson(res, 200, { ok: true, count: next.length });
}

async function loginOptions(req, res) {
  const credentials = await loadCredentials();
  if (!credentials.length)
    return lib.sendJson(res, 200, { ok: true, available: false });
  const rec = mintChallenge('login');
  await storeChallenge(rec);
  return lib.sendJson(res, 200, {
    ok: true,
    available: true,
    challenge_id: rec.id,
    publicKey: {
      challenge: rec.challenge,
      rpId: rpId(),
      allowCredentials: credentials.map(credentialDescriptor),
      userVerification: 'required',
      timeout: 120000,
    },
  });
}

async function login(req, res) {
  // every credential/challenge failure is the same generic 401 —
  // no oracle for which step rejected the attempt.
  const fail = () => lib.sendError(res, 401, 'unauthorized');
  const body = await lib.readJson(req);
  const cred = body && body.credential;
  const authenticatorData = cred && cred.response && fromB64url(cred.response.authenticatorData);
  const clientDataJSON = cred && cred.response && fromB64url(cred.response.clientDataJSON);
  const signature = cred && cred.response && fromB64url(cred.response.signature);
  const presentedId = cred && fromB64url(cred.id);
  if (!authenticatorData || !clientDataJSON || !signature || !presentedId) return fail();
  const rec = await consumeChallenge(body.challenge_id, 'login');
  if (!rec) return fail();
  const credentials = await loadCredentials();
  const id = b64url(presentedId);
  const credential = credentials.find((c) => c.id === id);
  if (!credential) return fail();
  let verified;
  try {
    verified = verifyAssertion({
      authenticatorData, clientDataJSON, signature,
      challenge: rec.challenge, credential, rp: rpId(),
    });
  } catch {
    return fail();
  }
  if (verified.signCount > (credential.signCount || 0)) {
    credential.signCount = verified.signCount;
    await saveCredentials(credentials);
  }
  // the same session _auth.js mints for the passcode, byte for byte.
  const exp = Date.now() + lib.SESSION_TTL_MS;
  const token = lib.signSession(exp);
  res.setHeader('Set-Cookie', lib.sessionCookie(token, req));
  return lib.sendJson(res, 200, { ok: true, exp });
}

async function status(req, res) {
  if (!lib.requireUi(req, res)) return;
  const credentials = await loadCredentials();
  return lib.sendJson(res, 200, {
    ok: true,
    count: credentials.length,
    // id prefix only, no key material — enough to tell two
    // credentials apart in a settings list, useless to an attacker.
    credentials: credentials.map((c) => ({
      id: c.id.slice(0, 8),
      label: c.label || '',
      created: c.created || null,
    })),
  });
}

const ACTIONS = {
  'register-options': ['POST', registerOptions],
  register: ['POST', register],
  'login-options': ['POST', loginOptions],
  login: ['POST', login],
  status: ['GET', status],
};

async function handler(req, res) {
  const q = lib.queryOf(req);
  // router.js routes are passkey-<action>; ?action= also works so
  // the handler can be driven directly (tests, relay debugging).
  const action = typeof q.action === 'string'
    ? q.action
    : String(q.route || '').replace(/^passkey-/, '');
  const entry = ACTIONS[action];
  if (!entry) return lib.sendError(res, 404, 'unknown passkey route');
  const [method, fn] = entry;
  if (req.method !== method) {
    res.setHeader('Allow', method);
    return lib.sendError(res, 405, 'method not allowed');
  }
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  try {
    return await fn(req, res);
  } catch (e) {
    if (e && e.status === 413) return lib.sendError(res, 413, 'body too large');
    if (e instanceof SyntaxError) return lib.sendError(res, 400, 'invalid json');
    return lib.sendError(res, (e && e.status) || 502, 'kv unavailable');
  }
}

module.exports = handler;
module.exports._test = {
  decodeCbor, coseToJwk, parseAuthData, verifyAttestation, verifyAssertion,
  originAllowed, rpId, mintChallenge, validateChallengeRecord, fromB64url, b64url,
};
