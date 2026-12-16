// f34 slice 1 ghost-text autocomplete tests (dec 16, 2026).
//
// covers: settings toggle default off (server prefs is the truth),
// no requests while off, debounced /complete after typing, ghost
// rendering in the mirror, tab accept (edits composer, never
// sends), esc dismissal that sticks at the same text, typing
// dismisses + refetches, stale-response sequence guard, accept
// chip tap (phone), slash popup keeps tab priority, ghost never
// fires on slash commands or empty composer.
//
// real index.html + app.js in jsdom, fetch stubbed at the api
// boundary. usage: node tests/test-complete-ghost.js
const fs = require('fs');
const path = require('path');

let JSDOM;
for (const candidate of ['jsdom',
    '/home/hatch/workspace/jsdom-test/node_modules/jsdom',
    '/home/hatch/workspace/themes/node_modules/jsdom']) {
  try { ({ JSDOM } = require(candidate)); break; } catch (e) { /* next */ }
}
if (!JSDOM) { console.error('jsdom not found'); process.exit(1); }

const HC = path.join(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(HC, 'index.html'), 'utf8');
const styleCss = fs.readFileSync(path.join(HC, 'style.css'), 'utf8');
const appJs = fs.readFileSync(path.join(HC, 'app.js'), 'utf8');

const results = [];
function check(name, ok, extra) {
  results.push([ok ? 'PASS' : 'FAIL', name, extra || '']);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- static ----------------------------------------------------------
check('ghost mirror + accept chip markup inside input wrap',
  indexHtml.includes('id="ghostMirror"') && indexHtml.includes('id="ghostChip"'));
check('settings toggle markup, unchecked by default',
  /id="completeToggle"[^>]*type="checkbox"/.test(indexHtml) &&
  !/id="completeToggle"[^>]*checked/.test(indexHtml));
check('css: mirror overlays textarea, pointer-events none, muted ghost',
  styleCss.includes('.ghost-mirror') &&
  styleCss.includes('pointer-events: none') &&
  /\.ghost-text \{[^}]*color: var\(--muted\)/.test(styleCss));
check('no autocomplete="off" anywhere in index',
  !indexHtml.includes('autocomplete="off"'));

// --- harness ---------------------------------------------------------
function makePage(state) {
  const dom = new JSDOM(indexHtml, {
    url: 'https://hardchats.casuconsulto.click/',
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.alert = () => {};
  w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  w.WebSocket = class { constructor() { this.readyState = 0; } send() {} close() {} };
  w.fetch = async (url, opts) => {
    const u = String(url);
    const reply = (data, status) => ({
      status: status || 200, ok: (status || 200) < 300,
      json: async () => data,
    });
    if (u.includes('/bownser-token')) {
      return reply({ ok: true, token: 'test-token',
        apiBase: 'https://api.casuconsulto.click/bownser',
        wsUrl: 'wss://api.casuconsulto.click/bownser/ws' });
    }
    if (u.includes('/complete/prefs')) {
      if (opts && opts.method === 'POST') {
        state.prefsPosts.push(JSON.parse(opts.body));
        state.enabled = JSON.parse(opts.body).enabled;
      }
      return reply({ ok: true, enabled: state.enabled, available: true, user: 'oz' });
    }
    if (u.endsWith('/complete')) {
      const body = JSON.parse(opts.body);
      state.completeReqs.push(body);
      if (state.completeDelay) await sleep(state.completeDelay);
      const completion = typeof state.completion === 'function'
        ? state.completion(body) : state.completion;
      return reply({ ok: true, completion, source: completion ? 'model' : 'none' });
    }
    if (u.includes('/conversations')) {
      return reply({ ok: true, conversations: [
        { id: 'irc:oz:ircd.chat:#tcpdirect', protocol: 'irc', user: 'oz',
          server: 'ircd.chat', channel: '#tcpdirect', users: 3, ui: true }] });
    }
    if (u.includes('/status')) {
      return reply({ ok: true, user: 'oz', nick: 'oz', server: 'ircd.chat', connected: true });
    }
    if (u.includes('/send')) { state.sends.push(JSON.parse(opts.body)); return reply({ ok: true }); }
    if (u.includes('/users')) return reply({ ok: true, users: [] });
    return reply({ ok: true, channels: ['#tcpdirect'], messages: [],
                   status: { state: 'online', nick: 'oz' } });
  };
  w.eval(appJs);
  return w;
}

(async () => {
  const state = { enabled: false, prefsPosts: [], completeReqs: [],
                  sends: [], completion: ' sense', completeDelay: 0 };
  const w = makePage(state);
  await sleep(80);
  const doc = w.document;
  const input = doc.getElementById('msgInput');
  const mirror = doc.getElementById('ghostMirror');
  const chip = doc.getElementById('ghostChip');
  const toggle = doc.getElementById('completeToggle');
  const type = (v) => {
    input.value = v;
    input.setSelectionRange(v.length, v.length);
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  const key = (k, opts) => {
    const e = new w.KeyboardEvent('keydown',
      Object.assign({ key: k, bubbles: true, cancelable: true }, opts || {}));
    input.dispatchEvent(e);
    return e;
  };
  const ghostText = () => {
    const el = mirror && mirror.querySelector('.ghost-text');
    return el ? el.textContent : '';
  };

  // default off: toggle unchecked, typing makes no requests
  check('toggle starts unchecked (server prefs off)', toggle && !toggle.checked);
  type('yeah that makes');
  await sleep(300);
  check('no /complete requests while off', state.completeReqs.length === 0,
    JSON.stringify(state.completeReqs));
  check('no ghost while off', ghostText() === '' && chip.hidden);

  // opt in via settings toggle -> prefs POST, then ghost flows
  toggle.checked = true;
  toggle.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(30);
  check('opt-in posts prefs enabled=true',
    state.prefsPosts.length === 1 && state.prefsPosts[0].enabled === true,
    JSON.stringify(state.prefsPosts));

  type('yeah that makes');
  await sleep(60);
  check('debounce: no request before ~150ms pause', state.completeReqs.length === 0);
  await sleep(250);
  check('one /complete after debounce, inline mode + conversation',
    state.completeReqs.length === 1 &&
    state.completeReqs[0].mode === 'inline' &&
    state.completeReqs[0].prefix === 'yeah that makes' &&
    state.completeReqs[0].conversation === 'irc:oz:ircd.chat:#tcpdirect',
    JSON.stringify(state.completeReqs));
  check('ghost renders completion text', ghostText() === ' sense',
    JSON.stringify(ghostText()));
  check('accept chip visible with ghost', !chip.hidden);

  // tab accepts: composer edits, nothing sends
  const tabEv = key('Tab');
  await sleep(30);
  check('tab accepts ghost into composer, no send',
    tabEv.defaultPrevented && input.value === 'yeah that makes sense' &&
    state.sends.length === 0, JSON.stringify(input.value));
  check('ghost cleared after accept', ghostText() === '' && chip.hidden);

  // esc dismisses and sticks at same text
  state.completeReqs.length = 0;
  type('yeah that makes');
  await sleep(300);
  check('ghost back after retype', ghostText() === ' sense');
  key('Escape');
  check('esc dismisses ghost', ghostText() === '' && chip.hidden);
  await sleep(300);
  check('esc stays dismissed at same text (no refetch)',
    ghostText() === '' && state.completeReqs.length === 1,
    'reqs=' + state.completeReqs.length);

  // typing dismisses, new pause refetches for the new prefix
  type('yeah that makes s');
  check('typing dismisses ghost immediately', ghostText() === '');
  await sleep(300);
  check('refetch for new prefix after pause',
    state.completeReqs.length === 2 &&
    state.completeReqs[1].prefix === 'yeah that makes s',
    JSON.stringify(state.completeReqs.map((r) => r.prefix)));

  // accept chip tap (phone path)
  check('ghost present for chip test', ghostText() === ' sense');
  chip.dispatchEvent(new w.Event('pointerdown', { bubbles: true, cancelable: true }));
  await sleep(30);
  check('chip tap accepts, no send',
    input.value === 'yeah that makes s sense' && state.sends.length === 0,
    JSON.stringify(input.value));

  // slash commands: no ghost, tab belongs to the popup
  state.completeReqs.length = 0;
  type('/jo');
  await sleep(300);
  check('no /complete for slash command prefix', state.completeReqs.length === 0);
  key('Tab');
  check('tab still accepts slash command', input.value === '/join ',
    JSON.stringify(input.value));

  // empty composer: no request
  type('');
  await sleep(300);
  check('no /complete on empty composer', state.completeReqs.length === 0);

  // stale response guard: slow first response must not overwrite
  state.completion = (body) => body.prefix.endsWith('makes') ? ' stale' : ' fresh';
  state.completeDelay = 250;
  type('yeah that makes');
  await sleep(200); // debounce fired, request in flight (slow)
  state.completeDelay = 0;
  type('yeah that makes sense to');
  await sleep(600); // both responses land; stale one last-ish
  check('stale response dropped by sequence guard',
    ghostText() === ' fresh', JSON.stringify(ghostText()));

  // opt back out: prefs POST, ghost + requests stop
  toggle.checked = false;
  toggle.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(30);
  check('opt-out posts prefs enabled=false',
    state.prefsPosts[state.prefsPosts.length - 1].enabled === false);
  check('ghost cleared on opt-out', ghostText() === '' && chip.hidden);
  state.completeReqs.length = 0;
  type('yeah that makes');
  await sleep(300);
  check('no requests after opt-out', state.completeReqs.length === 0);

  w.close();
  let fail = 0;
  for (const [st, name, extra] of results) {
    if (st === 'FAIL') fail++;
    console.log(st + ' ' + name + (extra ? ' — ' + extra : ''));
  }
  console.log((results.length - fail) + '/' + results.length + ' passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
