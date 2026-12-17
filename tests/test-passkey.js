// passkey server-half tests for hardchats (dec 17, 2026).
//
// a fixture authenticator lives in this file: real keypairs
// (EC P-256, Ed25519, RSA), hand-built cbor attestationObjects,
// authData and clientDataJSON, real signatures. covers the pure
// verify/parse functions (attestation -> jwk roundtrip, assertion
// verify, tampered signature / wrong challenge / origin / rp /
// flags / signCount all rejected, cose parse per alg, origin
// allowlist, challenge record validation) and the full handler
// flow against a stubbed kv fetch (register-options -> register ->
// status -> login-options -> login -> session cookie, challenge
// single-use on success and failure, dedupe, generic 401s).
//
// usage: node tests/test-passkey.js   (exit 0 = all pass)
'use strict';
const crypto = require('crypto');
const path = require('path');

const HC = path.join(__dirname, '..');
process.env.BOUNCER_UI_SECRET = 'test-secret';
process.env.KV_REST_API_URL = 'http://kv.test';
process.env.KV_REST_API_TOKEN = 'test-kv-token';
delete process.env.PASSKEY_RP_ID;

const lib = require(path.join(HC, 'api', 'bouncer', '_lib'));
const handler = require(path.join(HC, 'api', 'bouncer', '_passkey'));
const T = handler._test;

const results = [];
function check(name, ok, extra) {
  results.push([ok ? 'PASS' : 'FAIL', name, extra || '']);
}
function throws(fn) {
  try { fn(); return false; } catch { return true; }
}
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const RP = 'casuconsulto.click';
const ORIGIN = 'https://hardchats.casuconsulto.click';

// ------------------------------------------------- fixture authenticator ---

// minimal cbor encoder, just the shapes the fixture emits
function cborHead(major, arg) {
  const mt = major << 5;
  if (arg < 24) return Buffer.from([mt | arg]);
  if (arg < 256) return Buffer.from([mt | 24, arg]);
  if (arg < 65536) { const b = Buffer.alloc(3); b[0] = mt | 25; b.writeUInt16BE(arg, 1); return b; }
  const b = Buffer.alloc(5); b[0] = mt | 26; b.writeUInt32BE(arg, 1); return b;
}
function cbor(value) {
  if (typeof value === 'number')
    return Number.isInteger(value) && value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (typeof value === 'string') {
    const s = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, s.length), s]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (Array.isArray(value))
    return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  const entries = value instanceof Map ? [...value] : Object.entries(value);
  return Buffer.concat([cborHead(5, entries.length),
    ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

function makeAuthenticator(kind) {
  let pair, cose, alg, sign;
  if (kind === 'ec') {
    pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = pair.publicKey.export({ format: 'jwk' });
    alg = -7;
    cose = new Map([[1, 2], [3, -7], [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
    sign = (data) => crypto.sign('sha256', data, { key: pair.privateKey, dsaEncoding: 'der' });
  } else if (kind === 'ed') {
    pair = crypto.generateKeyPairSync('ed25519');
    const jwk = pair.publicKey.export({ format: 'jwk' });
    alg = -8;
    cose = new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, 'base64url')]]);
    sign = (data) => crypto.sign(null, data, pair.privateKey);
  } else {
    pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = pair.publicKey.export({ format: 'jwk' });
    alg = -257;
    cose = new Map([[1, 3], [3, -257],
      [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]);
    sign = (data) => crypto.sign('sha256', data,
      { key: pair.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
  }
  const credId = crypto.randomBytes(32);
  const publicJwk = pair.publicKey.export({ format: 'jwk' });

  function authData(opts) {
    opts = opts || {};
    const flags = opts.flags !== undefined ? opts.flags : 0x01 | 0x04 | (opts.attested ? 0x40 : 0);
    const head = Buffer.alloc(37);
    crypto.createHash('sha256').update(opts.rp || RP).digest().copy(head, 0);
    head[32] = flags;
    head.writeUInt32BE(opts.signCount || 0, 33);
    if (!opts.attested) return head;
    const len = Buffer.alloc(2);
    len.writeUInt16BE(credId.length, 0);
    return Buffer.concat([head, Buffer.alloc(16), len, credId, cbor(cose)]);
  }
  function clientData(type, challenge, opts) {
    opts = opts || {};
    return Buffer.from(JSON.stringify({
      type, challenge,
      origin: opts.origin || ORIGIN,
      crossOrigin: Boolean(opts.crossOrigin),
    }), 'utf8');
  }
  return {
    credId, alg, publicJwk,
    attestation(challenge, opts) {
      opts = opts || {};
      return {
        attestationObject: cbor({
          fmt: 'none', attStmt: {},
          authData: authData({ attested: true, signCount: opts.signCount || 0, ...opts }),
        }),
        clientDataJSON: clientData('webauthn.create', challenge, opts),
      };
    },
    assertion(challenge, opts) {
      opts = opts || {};
      const authenticatorData = authData({ signCount: opts.signCount || 0, ...opts });
      const clientDataJSON = clientData(opts.type || 'webauthn.get', challenge, opts);
      const signed = Buffer.concat([authenticatorData,
        crypto.createHash('sha256').update(clientDataJSON).digest()]);
      let signature = sign(signed);
      if (opts.tamper) { signature = Buffer.from(signature); signature[signature.length - 1] ^= 1; }
      return { authenticatorData, clientDataJSON, signature };
    },
  };
}

// ------------------------------------------------------------ pure tests ---

const ec = makeAuthenticator('ec');
const CH = b64(crypto.randomBytes(32));

{
  const att = ec.attestation(CH, { signCount: 3 });
  const v = T.verifyAttestation({ ...att, challenge: CH, rp: RP });
  check('attestation parse: credential id roundtrips', v.credentialId.equals(ec.credId));
  check('attestation parse: cose EC2 -> jwk matches generated key',
    v.alg === -7 && v.jwk.kty === 'EC' && v.jwk.crv === 'P-256' &&
    v.jwk.x === ec.publicJwk.x && v.jwk.y === ec.publicJwk.y);
  check('attestation parse: signCount carried', v.signCount === 3);

  const stored = { jwk: v.jwk, alg: v.alg, signCount: 3 };
  const good = ec.assertion(CH, { signCount: 4 });
  check('assertion verify: good signature, count advances',
    T.verifyAssertion({ ...good, challenge: CH, credential: stored, rp: RP }).signCount === 4);
  check('assertion verify: tampered signature fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 4, tamper: true }),
      challenge: CH, credential: stored, rp: RP })));
  check('assertion verify: wrong challenge fails',
    throws(() => T.verifyAssertion({ ...good, challenge: b64(crypto.randomBytes(32)), credential: stored, rp: RP })));
  check('assertion verify: wrong origin fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 4, origin: 'https://evil.example' }),
      challenge: CH, credential: stored, rp: RP })));
  check('assertion verify: other subdomain origin fails (allowlist is exact)',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 4, origin: 'https://other.casuconsulto.click' }),
      challenge: CH, credential: stored, rp: RP })));
  check('assertion verify: wrong rp id hash fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 4, rp: 'evil.example' }),
      challenge: CH, credential: stored, rp: RP })));
  check('assertion verify: missing UV fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 4, flags: 0x01 }),
      challenge: CH, credential: stored, rp: RP })));
  check('assertion verify: missing UP fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 4, flags: 0x04 }),
      challenge: CH, credential: stored, rp: RP })));
  check('assertion verify: create-type clientData fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 4, type: 'webauthn.create' }),
      challenge: CH, credential: stored, rp: RP })));
  check('assertion verify: crossOrigin fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 4, crossOrigin: true }),
      challenge: CH, credential: stored, rp: RP })));
  check('signCount: replayed count fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 3 }), challenge: CH, credential: stored, rp: RP })));
  check('signCount: counter dropping to 0 after nonzero fails',
    throws(() => T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 0 }), challenge: CH, credential: stored, rp: RP })));
  check('signCount: 0/0 (synced passkey) passes',
    T.verifyAssertion({
      ...ec.assertion(CH, { signCount: 0 }),
      challenge: CH, credential: { ...stored, signCount: 0 }, rp: RP }).signCount === 0);
  check('attestation: wrong challenge fails',
    throws(() => T.verifyAttestation({ ...att, challenge: 'nope', rp: RP })));
}

for (const kind of ['ed', 'rsa']) {
  const a = makeAuthenticator(kind);
  const att = a.attestation(CH);
  const v = T.verifyAttestation({ ...att, challenge: CH, rp: RP });
  check('cose ' + kind + ' parse: jwk roundtrips',
    v.alg === a.alg && Object.keys(a.publicJwk).every((k) => v.jwk[k] === a.publicJwk[k]),
    JSON.stringify(v.jwk));
  check('assertion verify: ' + kind + ' signature',
    T.verifyAssertion({
      ...a.assertion(CH, { signCount: 1 }), challenge: CH,
      credential: { jwk: v.jwk, alg: v.alg, signCount: 0 }, rp: RP }).signCount === 1);
}

check('cose: unsupported alg rejected',
  throws(() => T.coseToJwk(new Map([[1, 2], [3, -35], [-1, 2], [-2, Buffer.alloc(48)], [-3, Buffer.alloc(48)]]))));
check('cose: EC wrong curve rejected',
  throws(() => T.coseToJwk(new Map([[1, 2], [3, -7], [-1, 2], [-2, Buffer.alloc(32)], [-3, Buffer.alloc(32)]]))));
check('cbor: indefinite array/map decode',
  JSON.stringify(T.decodeCbor(Buffer.from([0x9f, 1, 2, 0xff]))) === '[1,2]' &&
  T.decodeCbor(Buffer.from([0xbf, 0x61, 0x61, 1, 0xff])).get('a') === 1);
check('cbor: truncated input throws', throws(() => T.decodeCbor(Buffer.from([0x42, 0x01]))));
check('cbor: trailing bytes throw', throws(() => T.decodeCbor(Buffer.from([0x01, 0x02]))));
check('cbor: oversized length claim throws, no huge alloc',
  throws(() => T.decodeCbor(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff, 0x01]))));

check('originAllowed: the three https origins',
  ['https://hardchats.casuconsulto.click',
   'https://hardchats.preview.casuconsulto.click',
   'https://casuconsulto.click'].every(T.originAllowed));
check('originAllowed: loopback dev with/without port',
  T.originAllowed('http://localhost:3000') && T.originAllowed('http://127.0.0.1:8080') &&
  T.originAllowed('http://localhost'));
check('originAllowed: rejects lookalikes',
  !T.originAllowed('https://hardchats.casuconsulto.click.evil.example') &&
  !T.originAllowed('http://hardchats.casuconsulto.click') &&
  !T.originAllowed('https://localhost:3000') &&
  !T.originAllowed('http://localhost.evil.example') &&
  !T.originAllowed('') && !T.originAllowed(undefined));

{
  const rec = T.mintChallenge('login');
  const raw = JSON.stringify({ challenge: rec.challenge, purpose: 'login', exp: rec.exp });
  check('challenge record: valid passes, 32-byte challenge',
    T.validateChallengeRecord(raw, 'login') !== null &&
    Buffer.from(rec.challenge, 'base64url').length === 32);
  check('challenge record: purpose mismatch rejected',
    T.validateChallengeRecord(raw, 'register') === null);
  check('challenge record: expired rejected',
    T.validateChallengeRecord(raw, 'login', rec.exp + 1) === null);
  check('challenge record: garbage rejected',
    T.validateChallengeRecord('not json', 'login') === null &&
    T.validateChallengeRecord(null, 'login') === null);
}
check('fromB64url: strict, junk rejected not skipped',
  T.fromB64url('aGVsbG8') !== null && T.fromB64url('aGVs bG8') === null &&
  T.fromB64url('!!!') === null && T.fromB64url('') === null);

// --------------------------------------------------------- handler flow ---

const kvStore = new Map();
const kvCommands = [];
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  const commands = JSON.parse(opts.body);
  const results = commands.map((cmd) => {
    kvCommands.push(cmd);
    const [name, key, value] = cmd;
    if (name === 'GET') return kvStore.has(key) ? kvStore.get(key) : null;
    if (name === 'SET') { kvStore.set(key, value); return 'OK'; }
    if (name === 'GETDEL') {
      const v = kvStore.has(key) ? kvStore.get(key) : null;
      kvStore.delete(key);
      return v;
    }
    throw new Error('unexpected kv command ' + name);
  });
  return { ok: true, status: 200, json: async () => results.map((result) => ({ result })) };
};

const session = lib.signSession(Date.now() + 60 * 1000);
function fakeReq(route, opts) {
  opts = opts || {};
  return {
    method: opts.method || 'POST',
    query: { route },
    body: opts.body,
    headers: Object.assign({ host: 'hardchats.casuconsulto.click' },
      opts.authed ? { cookie: 'bouncer_session=' + session } : {}),
    url: '/api/bouncer/passkey/x',
  };
}
function fakeRes() {
  return {
    code: null, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.code = c; return this; },
    json(o) { this.body = o; return this; },
  };
}
async function call(route, opts) {
  const res = fakeRes();
  await handler(fakeReq(route, opts), res);
  return res;
}
function credBody(challengeId, credId, response, extra) {
  return {
    challenge_id: challengeId,
    credential: {
      id: b64(credId),
      response: Object.fromEntries(
        Object.entries(response).map(([k, v]) => [k, b64(v)])),
    },
    ...extra,
  };
}

async function handlerTests() {
  let res = await call('passkey-login-options');
  check('handler: login-options with no credentials -> available:false',
    res.code === 200 && res.body.ok && res.body.available === false);

  res = await call('passkey-register-options');
  check('handler: register-options unauthed -> 401', res.code === 401);
  res = await call('passkey-status', { method: 'GET' });
  check('handler: status unauthed -> 401', res.code === 401);

  res = await call('passkey-register-options', { authed: true });
  const pk = res.body.publicKey;
  check('handler: register-options shape (rp, user, algs, uv, exclude)',
    res.code === 200 && pk.rp.id === RP && pk.rp.name === 'hardchats' &&
    pk.user.id === b64('oz') && pk.user.name === 'oz' &&
    JSON.stringify(pk.pubKeyCredParams.map((p) => p.alg)) === '[-7,-8,-257]' &&
    pk.authenticatorSelection.userVerification === 'required' &&
    pk.authenticatorSelection.residentKey === 'preferred' &&
    pk.attestation === 'none' && pk.timeout === 120000 &&
    Array.isArray(pk.excludeCredentials) && pk.excludeCredentials.length === 0);
  check('handler: challenge stored EX 300 under bouncer:passkey:challenge:<id>',
    kvCommands.some((c) => c[0] === 'SET' &&
      c[1] === 'bouncer:passkey:challenge:' + res.body.challenge_id &&
      c[3] === 'EX' && c[4] === 300 &&
      JSON.parse(c[2]).purpose === 'register'));

  const regBody = credBody(res.body.challenge_id, ec.credId,
    ec.attestation(pk.challenge), { label: 'test key' });
  res = await call('passkey-register', { authed: true, body: regBody });
  check('handler: register -> ok count 1', res.code === 200 && res.body.count === 1,
    JSON.stringify(res.body));
  const stored = JSON.parse(kvStore.get('bouncer:passkey:credentials'));
  check('handler: credential stored as {id,jwk,alg,signCount,created,label}',
    stored.length === 1 && stored[0].id === b64(ec.credId) &&
    stored[0].alg === -7 && stored[0].jwk.x === ec.publicJwk.x &&
    stored[0].label === 'test key' && typeof stored[0].created === 'number');

  res = await call('passkey-register', { authed: true, body: regBody });
  check('handler: register challenge replay -> 400 (GETDEL single-use)',
    res.code === 400 && kvCommands.some((c) => c[0] === 'GETDEL'));

  res = await call('passkey-status', { method: 'GET', authed: true });
  check('handler: status shows prefix+label+created, no key material',
    res.code === 200 && res.body.count === 1 &&
    res.body.credentials[0].id === b64(ec.credId).slice(0, 8) &&
    res.body.credentials[0].label === 'test key' &&
    !JSON.stringify(res.body).includes(ec.publicJwk.x));

  res = await call('passkey-register-options', { authed: true });
  check('handler: excludeCredentials carries existing credential',
    res.body.publicKey.excludeCredentials.length === 1 &&
    res.body.publicKey.excludeCredentials[0].id === b64(ec.credId) &&
    res.body.publicKey.excludeCredentials[0].type === 'public-key');
  // re-register the same authenticator: dedupe, count stays 1
  res = await call('passkey-register', {
    authed: true,
    body: credBody(res.body.challenge_id, ec.credId,
      ec.attestation(res.body.publicKey.challenge)),
  });
  check('handler: re-register same credential dedupes by id',
    res.code === 200 && res.body.count === 1 &&
    JSON.parse(kvStore.get('bouncer:passkey:credentials'))[0].label === 'test key');

  // login: wrong origin burns the challenge, generic 401 both times
  res = await call('passkey-login-options');
  check('handler: login-options available with allowCredentials + rpId',
    res.body.available === true && res.body.publicKey.rpId === RP &&
    res.body.publicKey.allowCredentials[0].id === b64(ec.credId) &&
    res.body.publicKey.userVerification === 'required');
  const badOrigin = credBody(res.body.challenge_id, ec.credId,
    ec.assertion(res.body.publicKey.challenge,
      { signCount: 1, origin: 'https://evil.example' }));
  const goodRetry = credBody(res.body.challenge_id, ec.credId,
    ec.assertion(res.body.publicKey.challenge, { signCount: 1 }));
  res = await call('passkey-login', { body: badOrigin });
  check('handler: login wrong origin -> generic 401',
    res.code === 401 && res.body.error === 'unauthorized');
  res = await call('passkey-login', { body: goodRetry });
  check('handler: failed login still consumed the challenge',
    res.code === 401);

  // login: happy path mints the same session cookie as _auth.js
  res = await call('passkey-login-options');
  res = await call('passkey-login', {
    body: credBody(res.body.challenge_id, ec.credId,
      ec.assertion(res.body.publicKey.challenge, { signCount: 1 })),
  });
  const cookie = res.headers['Set-Cookie'] || '';
  const token = (cookie.match(/bouncer_session=([^;]+)/) || [])[1];
  check('handler: login -> ok + exp + session cookie that verifies',
    res.code === 200 && res.body.ok && typeof res.body.exp === 'number' &&
    cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict') &&
    cookie.includes('Path=/api/bouncer') && lib.verifySession(token));
  check('handler: signCount persisted after login',
    JSON.parse(kvStore.get('bouncer:passkey:credentials'))[0].signCount === 1);

  // login: counter replay and tampered signature both generic 401
  res = await call('passkey-login-options');
  res = await call('passkey-login', {
    body: credBody(res.body.challenge_id, ec.credId,
      ec.assertion(res.body.publicKey.challenge, { signCount: 1 })),
  });
  check('handler: login signCount replay -> 401', res.code === 401);
  res = await call('passkey-login-options');
  res = await call('passkey-login', {
    body: credBody(res.body.challenge_id, ec.credId,
      ec.assertion(res.body.publicKey.challenge, { signCount: 2, tamper: true })),
  });
  check('handler: login tampered signature -> 401', res.code === 401);
  res = await call('passkey-login-options');
  res = await call('passkey-login', {
    body: credBody(res.body.challenge_id, crypto.randomBytes(32),
      ec.assertion(res.body.publicKey.challenge, { signCount: 2 })),
  });
  check('handler: login unknown credential id -> 401', res.code === 401);

  res = await call('passkey-login', { method: 'GET' });
  check('handler: wrong method -> 405', res.code === 405);
  res = await call('passkey-nope', { authed: true });
  check('handler: unknown passkey route -> 404', res.code === 404);
}

handlerTests().then(() => {
  global.fetch = realFetch;
  let fail = 0;
  for (const [st, name, extra] of results) {
    if (st === 'FAIL') fail++;
    console.log(st + ' ' + name + (extra ? ' — ' + extra : ''));
  }
  console.log((results.length - fail) + '/' + results.length + ' passed');
  process.exit(fail ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
