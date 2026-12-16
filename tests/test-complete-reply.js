// f34 slice 2 whole-reply suggestion tests (dec 16, 2026).
//
// covers: reply chip only when opted in + composer empty, chip /
// ctrl+. triggers one mode:"reply" request (no client transcript
// in the body — context is server-side), honest loading card,
// suggestion card distinct from ghost, deliberate accept only
// (use-reply tap or ctrl+. again; tab and enter never accept),
// esc / typing / dismiss-x cancel (incl. in-flight), empty result
// is an honest card, opt-out hides everything, never sends.
//
// real index.html + app.js in jsdom, fetch stubbed at the api
// boundary. usage: node tests/test-complete-reply.js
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
check('reply chip + card markup inside input wrap',
  indexHtml.includes('id="replyBtn"') && indexHtml.includes('id="replyCard"') &&
  indexHtml.includes('id="replyText"') && indexHtml.includes('id="replyUse"') &&
  indexHtml.includes('id="replyDismiss"'));
check('css: reply card overlays above composer, tap targets >= 40px',
  styleCss.includes('.reply-card') &&
  /\.reply-btn \{[^}]*min-height: 4[0-9]px/.test(styleCss) &&
  /\.reply-use \{[^}]*min-height: 4[0-9]px/.test(styleCss));
check('css: loading spinner for the seconds-long model leg',
  styleCss.includes('.reply-spinner'));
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
      if (state.completeDelay) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, state.completeDelay);
          if (opts.signal) opts.signal.addEventListener('abort', () => {
            clearTimeout(t); reject(new Error('aborted'));
          });
        });
      }
      if (body.mode === 'reply') {
        return reply({ ok: true, completion: state.replyCompletion,
          source: state.replyCompletion ? 'model' : 'none',
          reason: state.replyCompletion ? undefined : state.replyReason });
      }
      return reply({ ok: true, completion: ' sense', source: 'model' });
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
  const state = { enabled: false, prefsPosts: [], completeReqs: [], sends: [],
                  replyCompletion: 'yeah that makes sense to me honestly',
                  replyReason: 'no_context', completeDelay: 0 };
  const w = makePage(state);
  await sleep(80);
  const doc = w.document;
  const input = doc.getElementById('msgInput');
  const btn = doc.getElementById('replyBtn');
  const card = doc.getElementById('replyCard');
  const text = doc.getElementById('replyText');
  const use = doc.getElementById('replyUse');
  const dismiss = doc.getElementById('replyDismiss');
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
  const tap = (el) => el.dispatchEvent(
    new w.Event('pointerdown', { bubbles: true, cancelable: true }));

  // default off: no chip, ctrl+. does nothing
  check('reply chip hidden while off', btn && btn.hidden);
  key('.', { ctrlKey: true });
  await sleep(50);
  check('ctrl+. while off makes no request', state.completeReqs.length === 0);

  // opt in: chip appears on empty composer, hides while typing
  toggle.checked = true;
  toggle.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(30);
  check('reply chip visible opted-in + empty composer', !btn.hidden);
  type('yeah');
  check('reply chip hides once typing', btn.hidden);
  type('');
  check('reply chip back when composer emptied', !btn.hidden);

  // chip tap: loading card first, then the suggestion
  state.completeDelay = 120;
  tap(btn);
  await sleep(30);
  check('loading card while model thinks',
    !card.hidden && /suggesting/i.test(text.textContent) && use.hidden,
    JSON.stringify(text.textContent));
  check('one reply request, no client transcript',
    state.completeReqs.length === 1 &&
    state.completeReqs[0].mode === 'reply' &&
    state.completeReqs[0].prefix === '' &&
    state.completeReqs[0].conversation === 'irc:oz:ircd.chat:#tcpdirect' &&
    !('context' in state.completeReqs[0]),
    JSON.stringify(state.completeReqs));
  await sleep(200);
  state.completeDelay = 0;
  check('suggestion card shows whole reply + use button',
    !card.hidden && text.textContent === state.replyCompletion && !use.hidden,
    JSON.stringify(text.textContent));
  check('reply chip hidden while card shows', btn.hidden);

  // tab and enter never accept a whole reply (no reflex accept)
  key('Tab');
  check('tab does not accept reply', input.value === '' && !card.hidden);
  key('Enter');
  await sleep(30);
  check('enter does not accept or send reply',
    input.value === '' && state.sends.length === 0 && !card.hidden);

  // ctrl+. again is the deliberate keyboard accept
  key('.', { ctrlKey: true });
  check('ctrl+. accepts into composer, never sends',
    input.value === state.replyCompletion && card.hidden &&
    state.sends.length === 0, JSON.stringify(input.value));

  // use-reply tap (phone path)
  type('');
  key('.', { ctrlKey: true });
  await sleep(50);
  check('ctrl+. on empty composer fetches again', !card.hidden &&
    text.textContent === state.replyCompletion);
  tap(use);
  check('use-reply tap accepts, no send',
    input.value === state.replyCompletion && card.hidden &&
    state.sends.length === 0);

  // esc dismisses; typing dismisses
  type('');
  tap(btn);
  await sleep(50);
  key('Escape');
  check('esc dismisses reply card', card.hidden && input.value === '');
  tap(btn);
  await sleep(50);
  check('card back after esc + re-press', !card.hidden);
  type('x');
  check('typing dismisses reply card', card.hidden);

  // dismiss x cancels an in-flight request; late answer never lands
  type('');
  state.completeDelay = 250;
  tap(btn);
  await sleep(30);
  check('loading again for cancel test', !card.hidden);
  tap(dismiss);
  check('dismiss x hides loading card', card.hidden);
  await sleep(350);
  state.completeDelay = 0;
  check('cancelled suggestion never renders',
    card.hidden && input.value === '' && state.sends.length === 0);

  // empty result: honest card, no use button, esc clears
  state.replyCompletion = '';
  tap(btn);
  await sleep(50);
  check('empty result card is honest, no use button',
    !card.hidden && /no suggestion/i.test(text.textContent) && use.hidden,
    JSON.stringify(text.textContent));
  key('Escape');
  check('esc clears empty-result card', card.hidden);
  state.replyCompletion = 'yeah that makes sense to me honestly';

  // opt out: chip + card gone, no more requests
  tap(btn);
  await sleep(50);
  toggle.checked = false;
  toggle.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(30);
  check('opt-out hides chip and card', btn.hidden && card.hidden);
  state.completeReqs.length = 0;
  key('.', { ctrlKey: true });
  await sleep(50);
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
