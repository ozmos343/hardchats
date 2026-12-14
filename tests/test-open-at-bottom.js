// open-at-bottom + composer focus tests for hardchats (dec 13, 2026).
//
// oz: "opening up a chat/privmsg or whatever should default with
// the chatlog scrolled to the bottom and the input textarea
// focused".
//
// covers: initial load and conversation switch land at the log
// bottom with the composer focused on fine-pointer (desktop)
// devices; touch/coarse-pointer gets the bottom landing but no
// forced focus (no keyboard ambush on the phone); background
// message arrival never yanks scroll or focus — scrolled-up
// reading stays put, near-bottom keeps sticking (existing
// behavior, regression-guarded).
//
// jsdom has no layout, so log scroll metrics are mocked with a
// backing store. usage: node tests/test-open-at-bottom.js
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
const appJs = fs.readFileSync(path.join(HC, 'app.js'), 'utf8');

const results = [];
function check(name, ok, extra) {
  results.push([ok ? 'PASS' : 'FAIL', name, extra || '']);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let seq = 0;
function msg(channel, text) {
  seq++;
  return { id: 'm' + seq, ts: Date.now() - 60000 + seq * 1000,
           channel, nick: 'bob', text, type: 'message', direction: 'in' };
}

function makePage(store, finePointer) {
  const dom = new JSDOM(indexHtml, {
    url: 'https://hardchats.casuconsulto.click/',
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.alert = () => {};
  w.matchMedia = (q) => ({
    matches: q.includes('pointer: fine') ? finePointer : false,
    addEventListener: () => {},
  });
  w.fetch = async (url) => {
    const reply = (data) => ({ status: 200, ok: true, json: async () => data });
    const u = new URL(String(url), 'https://hardchats.casuconsulto.click');
    if (u.pathname.endsWith('/users')) return reply({ ok: true, users: [] });
    if (u.pathname.endsWith('/messages')) {
      const channel = u.searchParams.get('channel');
      const out = { ok: true, channels: [...store.channels],
                    status: { state: 'online', nick: 'oz' }, messages: [] };
      if (!channel) return reply(out);
      let messages = [...(store.messages[channel] || [])];
      const after = u.searchParams.get('after');
      if (after && !/^\d+$/.test(after)) {
        const idx = messages.findIndex((m) => m.id === after);
        if (idx >= 0) messages = messages.slice(idx + 1);
      } else if (after) {
        messages = messages.filter((m) => m.ts > Number(after));
      }
      out.channel = channel;
      out.messages = messages;
      return reply(out);
    }
    return reply({ ok: true });
  };
  // mock log layout: 1000px of history in a 200px viewport
  const log = w.document.getElementById('log');
  let scrollTop = 0;
  Object.defineProperties(log, {
    scrollHeight: { value: 1000, configurable: true },
    clientHeight: { value: 200, configurable: true },
    scrollTop: {
      get: () => scrollTop,
      set: (v) => { scrollTop = v; },
      configurable: true,
    },
  });
  w.eval(appJs);
  return w;
}

(async () => {
  const store = {
    channels: ['#alpha', '#beta'],
    messages: {
      '#alpha': [msg('#alpha', 'a1'), msg('#alpha', 'a2')],
      '#beta': [msg('#beta', 'b1'), msg('#beta', 'b2')],
    },
  };

  // --- desktop: initial load lands bottom + focused ---------------------
  const w = makePage(store, true);
  await sleep(120);
  const log = w.document.getElementById('log');
  const input = w.document.getElementById('msgInput');
  check('initial load: log scrolled to bottom', log.scrollTop === 1000,
    'scrollTop=' + log.scrollTop);
  check('initial load: composer focused (fine pointer)',
    w.document.activeElement === input);

  // --- switch: bottom + focus again --------------------------------------
  log.scrollTop = 0;
  input.blur();
  [...w.document.querySelectorAll('#channelList li button')]
    .find((b) => b.textContent.startsWith('#beta')).click();
  await sleep(120);
  check('switch: log scrolled to bottom', log.scrollTop === 1000,
    'scrollTop=' + log.scrollTop);
  check('switch: composer focused', w.document.activeElement === input);

  // --- background arrival: no yank when scrolled up ----------------------
  log.scrollTop = 0; // reading history
  input.blur();
  store.messages['#beta'].push(msg('#beta', 'new while reading'));
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  await sleep(100);
  check('arrival while scrolled up: scroll not yanked', log.scrollTop === 0,
    'scrollTop=' + log.scrollTop);
  check('arrival: focus not forced', w.document.activeElement !== input);

  // --- near bottom still sticks (existing behavior) ----------------------
  log.scrollTop = 790; // within the 80px stick threshold of 1000/200
  store.messages['#beta'].push(msg('#beta', 'new at bottom'));
  w.document.dispatchEvent(new w.Event('visibilitychange'));
  await sleep(100);
  check('arrival near bottom: sticks to bottom', log.scrollTop === 1000,
    'scrollTop=' + log.scrollTop);
  w.close();

  // --- touch: bottom landing, no keyboard ambush --------------------------
  const w2 = makePage(store, false);
  await sleep(120);
  const log2 = w2.document.getElementById('log');
  const input2 = w2.document.getElementById('msgInput');
  check('touch initial load: log at bottom', log2.scrollTop === 1000,
    'scrollTop=' + log2.scrollTop);
  check('touch initial load: composer not force-focused',
    w2.document.activeElement !== input2);
  [...w2.document.querySelectorAll('#channelList li button')]
    .find((b) => b.textContent.startsWith('#beta')).click();
  await sleep(120);
  check('touch switch: log at bottom', log2.scrollTop === 1000,
    'scrollTop=' + log2.scrollTop);
  check('touch switch: composer not force-focused',
    w2.document.activeElement !== input2);
  w2.close();

  let fail = 0;
  for (const [st, name, extra] of results) {
    if (st === 'FAIL') fail++;
    console.log(st + ' ' + name + (extra ? ' — ' + extra : ''));
  }
  console.log((results.length - fail) + '/' + results.length + ' passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
