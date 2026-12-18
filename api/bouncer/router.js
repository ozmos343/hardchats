// /api/bouncer/router — the single bouncer dispatch.
// every bouncer url maps here via the relay route table
// (relay/server.js ROUTES, canonical since the vercel exit;
// vercel.json/middleware.js retired dec 18 2026) with
// ?route=<name>. handlers live in this same dir as
// underscore-prefixed modules; this file dispatches to them by
// the route param. the public urls never change:
// /api/bouncer/ingest, /messages, /users, /send, /outbox, /ack, /auth,
// /status, /archive, /prune, /push/config, /push/subscribe,
// /push/unsubscribe, /passkey/session all still answer at their
// own urls, so the daemon and the ui need no changes.
// /api/bouncer/push/test is gone entirely (removed dec 9, 2026 —
// oz: not necessary): it 404s now, and the ui no longer offers it.
//
// the requires below are STATIC on purpose: bundlers and sync
// sets only include files seen in literal require() calls. a
// dynamic require('./_' + name) looks fine in node and passes
// every local test, but a shipped bundle can silently lack the
// handler files — exactly what the first router deploy did
// (dec 9, 2026). do not "simplify" this into a dynamic require.
const lib = require('./_lib');

const HANDLERS = {
  ack: require('./_ack'),
  archive: require('./_archive'),
  'bownser-token': require('./_bownser-token'),
  auth: require('./_auth'),
  ingest: require('./_ingest'),
  messages: require('./_messages'),
  outbox: require('./_outbox'),
  prune: require('./_prune'),
  send: require('./_send'),
  status: require('./_status'),
  'upload-token': require('./_upload-token'),
  'push-config': require('./_push-config'),
  'push-subscribe': require('./_push-subscribe'),
  'push-unsubscribe': require('./_push-unsubscribe'),
  // passkey ceremony + registry live in bownser (rp
  // hardchats.casuconsulto.click); this only adopts the minted
  // session as the ui cookie. see _passkey-session.js.
  'passkey-session': require('./_passkey-session'),
};

module.exports = async (req, res) => {
  const q = lib.queryOf(req);
  const route = typeof q.route === 'string' ? q.route : '';
  const handler = HANDLERS[route];
  if (!handler) return lib.sendError(res, 404, 'unknown bouncer route');
  return handler(req, res);
};
