// passkey session adoption tests (dec 18, 2026): the webauthn
// ceremony + registry live in bownser (rp hardchats.casuconsulto
// .click); this api only adopts the bownser-minted session token as
// the ui cookie. covers: valid token -> cookie + ok, bownser-shaped
// token (with user claim) accepted, tampered/expired/garbage ->
// 401 with no cookie, wrong method -> 405, and the retired kv
// verifier routes are gone from router + vercel rewrites + relay.
//
// usage: node tests/test-passkey-session.js   (exit 0 = all pass)
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HC = path.join(__dirname, '..');
process.env.BOUNCER_UI_SECRET = 'test-secret-passkey-session';

const lib = require(path.join(HC, 'api', 'bouncer', '_lib'));
const handler = require(path.join(HC, 'api', 'bouncer', '_passkey-session'));

const results = [];
function check(name, ok, extra) {
  results.push([name, Boolean(ok), extra]);
  if (!ok) console.error('FAIL', name, extra || '');
}

function mockRes() {
  return {
    headers: {}, body: '', statusCode: 0,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = JSON.stringify(o); return this; },
    send(b) { this.body = b; return this; },
  };
}

function bownserToken(exp, user) {
  // bownser signSessionFor shape: {"v":1,"exp":<ms>,"user":"oz"}
  const payload = Buffer.from(
    JSON.stringify({ v: 1, exp, user })).toString('base64url');
  const sig = crypto.createHmac('sha256', process.env.BOUNCER_UI_SECRET)
    .update(payload).digest('base64url');
  return payload + '.' + sig;
}

(async () => {
  const req = (method, body) => ({
    method, body, headers: { host: 'hardchats.casuconsulto.click' },
  });

  // valid ui-family token adopts as cookie
  let res = mockRes();
  const tok = lib.signSession(Date.now() + 60000);
  await handler(req('POST', { token: tok }), res);
  check('valid token 200', res.statusCode === 200, res.statusCode);
  check('cookie set', String(res.headers['set-cookie'] || '')
    .startsWith('bouncer_session=' + tok), res.headers['set-cookie']);
  check('cookie httponly', String(res.headers['set-cookie'] || '')
    .includes('HttpOnly'));

  // bownser-shaped token (user claim) adopts too — this is the
  // actual passkey-login token shape
  res = mockRes();
  const bwTok = bownserToken(Date.now() + 60000, 'oz');
  await handler(req('POST', { token: bwTok }), res);
  check('bownser token 200', res.statusCode === 200, res.statusCode);
  check('bownser cookie set', String(res.headers['set-cookie'] || '')
    .startsWith('bouncer_session=' + bwTok));

  // tampered signature refused, no cookie
  res = mockRes();
  await handler(req('POST', { token: bwTok.slice(0, -2) + 'xx' }), res);
  check('tampered 401', res.statusCode === 401, res.statusCode);
  check('tampered no cookie', !res.headers['set-cookie']);

  // expired refused
  res = mockRes();
  await handler(req('POST', { token: bownserToken(Date.now() - 1000, 'oz') }), res);
  check('expired 401', res.statusCode === 401, res.statusCode);

  // garbage / missing refused
  for (const body of [ { token: 'nope' }, { token: '' }, { token: 123 }, {} ]) {
    res = mockRes();
    await handler(req('POST', body), res);
    check('garbage 401 ' + JSON.stringify(body), res.statusCode === 401,
      res.statusCode);
  }

  // wrong method
  res = mockRes();
  await handler(req('GET', {}), res);
  check('get 405', res.statusCode === 405, res.statusCode);

  // retired kv verifier: file gone, routes gone everywhere
  check('_passkey.js deleted',
    !fs.existsSync(path.join(HC, 'api', 'bouncer', '_passkey.js')));
  const routerSrc = fs.readFileSync(
    path.join(HC, 'api', 'bouncer', 'router.js'), 'utf8');
  const vercel = fs.readFileSync(path.join(HC, 'vercel.json'), 'utf8');
  const relay = fs.readFileSync(path.join(HC, 'relay', 'server.js'), 'utf8');
  for (const dead of ['passkey-register', 'passkey-login', 'passkey-status']) {
    check('router drops ' + dead, !routerSrc.includes(dead));
    check('vercel drops ' + dead, !vercel.includes(dead));
    check('relay drops ' + dead, !relay.includes(dead));
  }
  check('router has passkey-session', routerSrc.includes("'passkey-session'"));
  check('vercel has passkey/session', vercel.includes('/api/bouncer/passkey/session'));
  check('relay has passkey/session', relay.includes('/api/bouncer/passkey/session'));

  // client points at bownser, not the retired routes
  const app = fs.readFileSync(path.join(HC, 'app.js'), 'utf8');
  check('app uses bownser passkey endpoints',
    app.includes('/auth/passkey/options') &&
    app.includes('/auth/passkey/enroll'));
  check('app drops retired routes',
    !app.includes('/passkey/login-options') &&
    !app.includes('/passkey/register'));

  const failed = results.filter((r) => !r[1]);
  console.log(results.length - failed.length + '/' + results.length +
    ' passkey-session checks passed');
  process.exit(failed.length ? 1 : 0);
})();
