// unread (#) affix tests for hardchats (dec 13, 2026).
//
// oz: "having (#) affixes for each room /chat that i am in when it
// has new chats i haven't seen yet would be helpful."
//
// covers: backlog baseline on first load (history-on-join never
// badges), counting in other conversations (channels + dms), own
// messages and presence/system noise excluded, action/notice
// counted, clear-on-view, a conversation appearing mid-session
// (new dm) badging, persisted last-seen counting messages that
// arrived while away, hidden-tab accrual in the open conversation
// clearing on visibilitychange, and the affix css (theme vars,
// phone strip).
//
// the page under test is the real index.html + app.js in jsdom,
// fetch stubbed at the api boundary with the real /messages
// semantics (limit window, after=id/ts). a poll is triggered by
// dispatching visibilitychange while visible — the same path the
// app itself uses on tab return — except the hidden-tab case,
// which waits for the real poll timer.
// usage: node tests/test-unread.js   (exit 0 = all pass)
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

// --- static: css -------------------------------------------------------
const chanCss = styleCss.slice(styleCss.indexOf('.chan-list {'),
  styleCss.indexOf('.ctx-menu {'));
check('css: unread affix styled with theme vars, no hard-coded colors',
  chanCss.includes('.unread') &&
  /var\(--(amber|green|cyan)\)/.test(chanCss) &&
  !/#[0-9a-f]{3,8}\b/i.test(chanCss.slice(chanCss.indexOf('.unread'))));

// --- harness -----------------------------------------------------------
let seq = 0;
function msg(channel, nick, text, opts) {
  opts = opts || {};
  seq++;
  return {
    id: 'm' + seq, ts: opts.ts || Date.now(), channel, nick, text,
    type: opts.type || 'message', direction: opts.direction || 'in',
  };
}

function makePage(store, seedStorage) {
  const dom = new JSDOM(indexHtml, {
    url: 'https://hardchats.casuconsulto.click/',
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.alert = () => {};
  w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  if (seedStorage) {
    for (const [k, v] of Object.entries(seedStorage)) w.localStorage.setItem(k, v);
  }
  w.fetch = async (url, opts) => {
    const reply = (data) => ({ status: 200, ok: true, json: async () => data });
    const u = new URL(String(url), 'https://hardchats.casuconsulto.click');
    if (u.pathname.endsWith('/send')) return reply({ ok: true });
    if (u.pathname.endsWith('/users')) return reply({ ok: true, users: [] });
    if (u.pathname.endsWith('/messages')) {
      const channel = u.searchParams.get('channel');
      const out = {
        ok: true, channels: [...store.channels],
        status: { state: 'online', nick: 'oz' }, messages: [],
      };
      if (!channel) return reply(out);
      const limit = Math.min(Math.max(parseInt(u.searchParams.get('limit'), 10) || 100, 1), 200);
      let messages = (store.messages[channel] || []).slice(-limit);
      const after = u.searchParams.get('after');
      if (after) {
        if (/^\d+$/.test(after)) {
          messages = messages.filter((m) => m.ts > Number(after));
        } else {
          const idx = messages.findIndex((m) => m.id === after);
          if (idx >= 0) messages = messages.slice(idx + 1);
        }
      }
      out.channel = channel;
      out.messages = messages;
      return reply(out);
    }
    return reply({ ok: true });
  };
  w.eval(appJs);
  return w;
}

function rows(w) {
  return [...w.document.querySelectorAll('#channelList li')].map((li) => ({
    conv: li.dataset.conv,
    text: li.textContent.trim(),
    active: li.classList.contains('active'),
    button: li.querySelector('button'),
  }));
}
function rowText(w, conv) {
  const r = rows(w).find((x) => x.conv === conv);
  return r ? r.text : '(missing)';
}
async function pollNow(w) {
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  await sleep(80);
}

(async () => {
  const past = Date.now() - 3600e3;
  // --- first load: backlog baselines, no badges -----------------------
  const store = {
    channels: ['#alpha', '#beta', 'carol'],
    messages: {
      '#alpha': [msg('#alpha', 'bob', 'old alpha', { ts: past })],
      '#beta': [
        msg('#beta', 'bob', 'old beta 1', { ts: past + 1000 }),
        msg('#beta', 'dana', 'old beta 2', { ts: past + 2000 }),
      ],
      carol: [msg('carol', 'carol', 'old dm', { ts: past + 3000 })],
    },
  };
  const w = makePage(store);
  await sleep(120); // bootstrap + first unread sweep
  check('first load: backlog history does not badge',
    rowText(w, '#alpha') === '#alpha' &&
    rowText(w, '#beta') === '#beta' &&
    rowText(w, 'carol') === 'carol',
    rows(w).map((r) => r.text).join(' | '));
  check('first load: last-seen persisted to localStorage',
    !!w.localStorage.getItem('hardchatsLastSeen.v1'));

  // --- new messages in other conversations count -----------------------
  store.messages['#beta'].push(
    msg('#beta', 'bob', 'new 1'),
    msg('#beta', 'dana', 'waves', { type: 'action' }),
    msg('#beta', 'erin', 'erin joined', { type: 'join' }),
    msg('#beta', 'oz', 'my own echo'),           // own nick, direction in
    msg('#beta', 'bob', 'a notice', { type: 'notice' }),
    msg('#beta', 'bob', 'bob parted', { type: 'part' }),
  );
  store.messages.carol.push(msg('carol', 'carol', 'new dm'));
  await pollNow(w);
  check('other channel: (#) counts message+action+notice only',
    rowText(w, '#beta') === '#beta (3)', rowText(w, '#beta'));
  check('dm: (#) affix counts too',
    rowText(w, 'carol') === 'carol (1)', rowText(w, 'carol'));
  check('open conversation: no affix',
    rowText(w, '#alpha') === '#alpha', rowText(w, '#alpha'));

  // --- a conversation appearing mid-session badges ----------------------
  store.channels.push('frank');
  store.messages.frank = [msg('frank', 'frank', 'hey, first dm')];
  await pollNow(w);
  check('new dm appearing mid-session badges its first message',
    rowText(w, 'frank') === 'frank (1)', rowText(w, 'frank'));

  // --- clear on view -----------------------------------------------------
  rows(w).find((r) => r.conv === '#beta').button.click();
  await sleep(120);
  check('switching to a conversation clears its affix',
    rowText(w, '#beta') === '#beta', rowText(w, '#beta'));
  store.messages['#alpha'].push(msg('#alpha', 'bob', 'while you were away'));
  await pollNow(w);
  check('previously-open conversation accrues once left',
    rowText(w, '#alpha') === '#alpha (1)', rowText(w, '#alpha'));

  // --- hidden tab: open conversation accrues, clears on return ----------
  Object.defineProperty(w.document, 'hidden', { value: true, configurable: true });
  store.messages['#beta'].push(msg('#beta', 'bob', 'while tab hidden'));
  await sleep(2100); // real poll timer (1750ms visible cadence, scheduled pre-hide)
  check('hidden tab: open conversation accrues unread',
    rowText(w, '#beta') === '#beta (1)', rowText(w, '#beta'));
  Object.defineProperty(w.document, 'hidden', { value: false, configurable: true });
  await pollNow(w);
  check('visibility return clears the open conversation',
    rowText(w, '#beta') === '#beta', rowText(w, '#beta'));
  const savedLastSeen = w.localStorage.getItem('hardchatsLastSeen.v1');
  w.close();

  // --- persisted last-seen: away messages badge on reload ----------------
  // reload lands on #alpha (first channel): viewing it clears its (1).
  // #beta was clean when the tab closed; one away message must badge.
  store.messages['#beta'].push(msg('#beta', 'bob', 'arrived while away'));
  const w2 = makePage(store, { 'hardchatsLastSeen.v1': savedLastSeen });
  await sleep(150);
  check('reload: messages newer than persisted last-seen badge',
    rowText(w2, '#beta') === '#beta (1)', rowText(w2, '#beta'));
  check('reload: landing conversation clears, unseen dm keeps its count',
    rowText(w2, '#alpha') === '#alpha' && rowText(w2, 'carol') === 'carol (1)',
    rows(w2).map((r) => r.text).join(' | '));
  w2.close();

  let fail = 0;
  for (const [st, name, extra] of results) {
    if (st === 'FAIL') fail++;
    console.log(st + ' ' + name + (extra ? ' — ' + extra : ''));
  }
  console.log((results.length - fail) + '/' + results.length + ' passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
