// long-press context menu tests for hardchats (dec 13, 2026).
//
// oz: "for hardchats: long press should open context menu on mobile".
//
// the desktop context menu lives on conversation rows (part/close,
// copy name); long-press opens that same menu on touch, and message
// rows get the same treatment (mention / message / copy message).
// covers: hold ~500ms opens, move cancels, short tap doesn't, mouse
// doesn't, the click after a long-press is swallowed (menu stays,
// no mention/link activation), and the menu clamps inside a phone
// viewport. jsdom has no layout, so menu size + viewport are mocked.
//
// usage: node tests/test-long-press.js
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
function msg(channel, nick, text) {
  seq++;
  return { id: 'm' + seq, ts: Date.now() - 60000 + seq * 1000,
           channel, nick, text, type: 'message', direction: 'in' };
}

function makePage(store) {
  const dom = new JSDOM(indexHtml, {
    url: 'https://hardchats.casuconsulto.click/',
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.alert = () => {};
  w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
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
  // phone viewport + a menu with real size, for the clamping math
  Object.defineProperties(w, {
    innerWidth: { value: 360, configurable: true },
    innerHeight: { value: 740, configurable: true },
  });
  w.eval(appJs);
  const menu = w.document.getElementById('ctxMenu');
  Object.defineProperties(menu, {
    offsetWidth: { value: 200, configurable: true },
    offsetHeight: { value: 150, configurable: true },
  });
  return w;
}

function pointer(w, type, target, x, y, pointerType) {
  const e = new w.Event(type, { bubbles: true, cancelable: true });
  Object.assign(e, {
    clientX: x, clientY: y, pointerType: pointerType || 'touch',
    pointerId: 1, button: 0, isPrimary: true,
  });
  target.dispatchEvent(e);
  return e;
}

(async () => {
  const store = {
    channels: ['#alpha', '#beta'],
    messages: {
      '#alpha': [msg('#alpha', 'bob', 'hello there'), msg('#alpha', 'carol', 'hi bob'),
        // channel topic (332: nick is the server) + an old stored row
        // from before topic was a system type (coerced to 'message')
        { ...msg('#alpha', 'ircd.chat', 'welcome to alpha'), type: 'topic' },
        msg('#alpha', 'ircd.chat', 'old stored topic'),
        { ...msg('#alpha', 'dave', 'joined'), type: 'join' },
        { ...msg('#alpha', 'oz', 'my own words'), direction: 'out' }],
      '#beta': [msg('#beta', 'bob', 'beta msg')],
    },
  };
  const w = makePage(store);
  await sleep(150);
  const doc = w.document;
  const menu = doc.getElementById('ctxMenu');
  const menuLabels = () => [...menu.querySelectorAll('button')].map((b) => b.textContent);
  const chanLi = (name) => [...doc.querySelectorAll('#channelList li')]
    .find((li) => li.dataset.conv === name);
  const msgRow = () => doc.querySelector('#log .msg[data-nick="bob"]');

  check('setup: channel rows + message rows rendered',
    !!chanLi('#beta') && !!msgRow());

  // --- long press a conversation row: same menu as right-click ----------
  pointer(w, 'pointerdown', chanLi('#beta'), 40, 100);
  await sleep(650);
  check('long-press conversation: menu opens', !menu.hidden);
  check('long-press conversation: part + copy name items',
    menuLabels().join('|') === 'part #beta|copy name', menuLabels().join('|'));
  // the finger lifts: the trailing click must not dismiss the menu
  pointer(w, 'pointerup', chanLi('#beta'), 40, 100);
  chanLi('#beta').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  await sleep(30);
  check('click after long-press: menu stays open', !menu.hidden);
  // tap outside dismisses (existing desktop behavior)
  doc.body.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  check('tap outside: menu dismisses', menu.hidden);

  // --- short tap: no menu -------------------------------------------------
  pointer(w, 'pointerdown', chanLi('#beta'), 40, 100);
  await sleep(120);
  pointer(w, 'pointerup', chanLi('#beta'), 40, 100);
  await sleep(600);
  check('short tap: no menu', menu.hidden);

  // --- move cancels (scrolling) -------------------------------------------
  pointer(w, 'pointerdown', msgRow(), 100, 300);
  await sleep(150);
  pointer(w, 'pointermove', msgRow(), 100, 340); // 40px: a scroll, not a press
  await sleep(600);
  check('move beyond threshold: press cancelled, no menu', menu.hidden);
  pointer(w, 'pointerup', msgRow(), 100, 340);

  // --- long press a message row -------------------------------------------
  pointer(w, 'pointerdown', msgRow(), 100, 300);
  await sleep(650);
  check('long-press message: menu opens', !menu.hidden);
  check('long-press message: mention/message/copy items',
    menuLabels().join('|') === 'mention bob|message bob|copy message',
    menuLabels().join('|'));
  pointer(w, 'pointerup', msgRow(), 100, 300);
  // trailing click swallowed: no mention lands in the composer
  msgRow().dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  await sleep(30);
  check('click after message long-press: menu stays, no mention',
    !menu.hidden && doc.getElementById('msgInput').value === '',
    'input=' + JSON.stringify(doc.getElementById('msgInput').value));
  doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  check('escape: menu dismisses', menu.hidden);

  // --- clamping at phone width: press near bottom-right corner ------------
  pointer(w, 'pointerdown', msgRow(), 350, 730);
  await sleep(650);
  const left = parseFloat(menu.style.left), top = parseFloat(menu.style.top);
  check('clamp: menu inside 360x740 viewport',
    !menu.hidden && left + 200 <= 360 && top + 150 <= 740 && left >= 0 && top >= 0,
    'left=' + left + ' top=' + top);
  pointer(w, 'pointerup', msgRow(), 350, 730);
  await sleep(800); // let click suppression expire
  doc.body.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  check('outside tap after suppression window: dismisses', menu.hidden);

  // --- mouse long-press: gated out (right-click is the desktop path) ------
  pointer(w, 'pointerdown', msgRow(), 100, 300, 'mouse');
  await sleep(650);
  check('mouse hold: no menu', menu.hidden);
  pointer(w, 'pointerup', msgRow(), 100, 300, 'mouse');

  // --- desktop right-click on a message: same menu -------------------------
  const rc = new w.MouseEvent('contextmenu',
    { bubbles: true, cancelable: true, clientX: 100, clientY: 300 });
  msgRow().dispatchEvent(rc);
  check('right-click message: menu opens, native menu suppressed',
    !menu.hidden && rc.defaultPrevented &&
    menuLabels().join('|') === 'mention bob|message bob|copy message',
    menuLabels().join('|'));
  doc.body.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));

  // --- normal tap on a message still mentions ------------------------------
  await sleep(50);
  msgRow().dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  check('plain tap message: mention still works',
    doc.getElementById('msgInput').value.startsWith('bob: '),
    'input=' + JSON.stringify(doc.getElementById('msgInput').value));

  // --- non-message rows: no menu, native context menu left alone ---------
  // oz dec 13: right-clicking the channel topic offered
  // "mention ircd.chat / message ircd.chat" — the topic line is not
  // a message from the server. same for system lines and own rows:
  // only rows with a real author nick get the message menu.
  const rowByText = (t) => [...doc.querySelectorAll('#log .msg')]
    .find((r) => r.textContent.includes(t));
  const rightClick = (row) => {
    const e = new w.MouseEvent('contextmenu',
      { bubbles: true, cancelable: true, clientX: 100, clientY: 300 });
    row.dispatchEvent(e);
    return e;
  };
  for (const [label, text] of [['topic', 'welcome to alpha'],
                               ['old stored topic', 'old stored topic'],
                               ['join system line', 'joined'],
                               ['own message', 'my own words']]) {
    const row = rowByText(text);
    const e = row && rightClick(row);
    check('right-click ' + label + ': no menu, native menu not suppressed',
      !!row && menu.hidden && !e.defaultPrevented,
      row ? 'labels=' + menuLabels().join('|') : 'row not rendered');
    if (!menu.hidden) {
      doc.body.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
    }
  }
  check('topic rows carry no author nick',
    !rowByText('welcome to alpha').dataset.nick &&
    !rowByText('old stored topic').dataset.nick);
  // long-press on the topic: no menu either
  const topicRow = rowByText('welcome to alpha');
  pointer(w, 'pointerdown', topicRow, 100, 300);
  await sleep(650);
  check('long-press topic: no menu', menu.hidden, menuLabels().join('|'));
  pointer(w, 'pointerup', topicRow, 100, 300);
  if (!menu.hidden) {
    doc.body.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  }
  // and a real message row still opens after all that
  const e2 = rightClick(msgRow());
  check('right-click message after topic checks: menu still opens',
    !menu.hidden && e2.defaultPrevented &&
    menuLabels().join('|') === 'mention bob|message bob|copy message',
    menuLabels().join('|'));
  doc.body.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));

  w.close();
  let fail = 0;
  for (const [st, name, extra] of results) {
    if (st === 'FAIL') fail++;
    console.log(st + ' ' + name + (extra ? ' — ' + extra : ''));
  }
  console.log((results.length - fail) + '/' + results.length + ' passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
