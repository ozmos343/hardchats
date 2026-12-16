// f31 oz read-only view of tacitus (dec 16, 2026): default view
// oz unchanged; deliberate switch shows tacitus conversations/
// history/status read-only (composer + join hidden, no send-as);
// live mirror events render only in the matching view; switching
// back restores oz. jsdom, fetch/ws stubbed like test-transport.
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
const nowSec = Date.now() / 1000;

function makePage() {
  const dom = new JSDOM(indexHtml, {
    url: 'https://hardchats.casuconsulto.click/',
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.alert = () => {};
  w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  const fetches = [];
  const reply = (data, status) => ({
    status: status || 200, ok: (status || 200) < 300,
    json: async () => data,
  });
  w.fetch = async (url) => {
    const u = String(url);
    fetches.push(u);
    if (u.includes('/bownser-token')) {
      return reply({ ok: true, token: 'tok123', exp: Date.now() + 3600000,
        apiBase: 'https://api.casuconsulto.click/bownser',
        wsUrl: 'wss://api.casuconsulto.click/bownser/ws' });
    }
    if (u.includes('/bownser/conversations')) {
      if (u.includes('user=tacitus')) return reply({ ok: true, view_user: 'tacitus', conversations: [
        { id: 'irc:tacitus:ircd.chat:#hardchats-test', user: 'tacitus', server: 'ircd.chat', channel: '#hardchats-test', users: 3, ui: true },
        { id: 'irc:tacitus:ircd.chat:#tcpdirect', user: 'tacitus', server: 'ircd.chat', channel: '#tcpdirect', users: 45, ui: true },
      ] });
      return reply({ ok: true, view_user: 'oz', conversations: [
        { id: 'irc:oz:ircd.chat:#tcpdirect', user: 'oz', server: 'ircd.chat', channel: '#tcpdirect', users: 45, ui: true },
      ] });
    }
    if (u.includes('/bownser/status')) {
      if (u.includes('user=tacitus')) return reply({ ok: true, user: 'oz', view_user: 'tacitus',
        connected: true, nick: 'tacitus', server: 'ircd.chat',
        servers: [{ user: 'tacitus', server: 'ircd.chat', nick: 'tacitus', connected: true, enabled: true }] });
      return reply({ ok: true, user: 'oz', view_user: 'oz', connected: true, nick: 'oz', server: 'ircd.chat' });
    }
    if (u.includes('/bownser/recent')) {
      const conv = decodeURIComponent(u.split('conversation=')[1].split('&')[0]);
      if (conv.startsWith('irc:tacitus:')) return reply({ ok: true, messages: [
        { id: 't1', ts: nowSec - 30, type: 'privmsg', channel: '#hardchats-test', nick: 'oz', text: 'tacitus view line' },
      ] });
      return reply({ ok: true, messages: [
        { id: 'e1', ts: nowSec - 30, type: 'privmsg', channel: '#tcpdirect', nick: 'bob', text: 'oz view line' },
      ] });
    }
    if (u.includes('/bownser/users')) {
      return reply({ ok: true, users: [{ nick: 'tacitus', modes: '', prefix: '' }, { nick: 'oz', modes: '', prefix: '' }], count: 2 });
    }
    return reply({ ok: true });
  };
  const sockets = [];
  w.WebSocket = class FakeWS {
    constructor(url, protocols) {
      this.url = url; this.protocols = protocols;
      this.readyState = 1; this.sent = [];
      sockets.push(this);
      setTimeout(() => { if (this.onopen) this.onopen(); }, 0);
    }
    send(data) {
      const m = JSON.parse(data);
      this.sent.push(m);
      if (m.client_id && this.onmessage) {
        setTimeout(() => this.onmessage({ data: JSON.stringify(
          { type: 'ack', client_id: m.client_id, ok: true }) }), 0);
      }
    }
    close() { this.readyState = 3; if (this.onclose) this.onclose(); }
    push(env) { if (this.onmessage) this.onmessage({ data: JSON.stringify(env) }); }
  };
  w.eval(appJs);
  return { w, fetches, sockets };
}

(async () => {
  const { w, fetches, sockets } = makePage();
  await sleep(150);
  const doc = w.document;
  const logText = () => doc.getElementById('log').textContent;
  const chanText = () => doc.getElementById('channelList').textContent;
  const btn = doc.getElementById('viewSwitchBtn');

  check('default view is oz (parity)', logText().includes('oz view line') &&
    chanText().includes('#tcpdirect') && !chanText().includes('#hardchats-test'),
    chanText() + ' | ' + logText());
  check('switch button present, names oz view',
    !!btn && btn.textContent.includes('oz'), btn && btn.textContent);
  check('composer visible in oz view',
    !doc.getElementById('composer').hidden);

  const ws = sockets[0];
  ws.push({ type: 'hello', seq: 5, user: 'oz',
    status: { nick: 'oz', server: 'ircd.chat', connected: true, user: 'oz' },
    conversations: [{ id: 'irc:oz:ircd.chat:#tcpdirect', user: 'oz', channel: '#tcpdirect', server: 'ircd.chat', ui: true }],
    mark_read: {} });
  await sleep(20);
  // tacitus mirror event while in oz view: must not render/badge
  ws.push({ type: 'event', seq: 6, user: 'tacitus',
    conversation: 'irc:tacitus:ircd.chat:#tcpdirect',
    event: { id: 'x1', ts: nowSec, type: 'privmsg', channel: '#tcpdirect', nick: 'sniff', text: 'mirror leak check' } });
  await sleep(20);
  check('tacitus mirror event hidden in oz view',
    !logText().includes('mirror leak check'), logText());

  btn.click();
  await sleep(150);
  check('tacitus view fetches ?user=tacitus conversations+status',
    fetches.some((u) => u.includes('/conversations?user=tacitus')) &&
    fetches.some((u) => u.includes('/status?user=tacitus')), fetches.join(' '));
  check('tacitus conversations listed', chanText().includes('#hardchats-test'), chanText());
  check('tacitus recent rendered (read-only history)',
    logText().includes('tacitus view line'), logText());
  check('composer + join hidden in tacitus view (no send-as)',
    doc.getElementById('composer').hidden &&
    doc.getElementById('joinForm').hidden);
  check('status shows tacitus nick', doc.getElementById('statusMeta').textContent.includes('tacitus'),
    doc.getElementById('statusMeta').textContent);
  check('switch button names tacitus view', btn.textContent.includes('tacitus'));

  // navigate within tacitus view to the test channel
  const chanBtn = [...doc.querySelectorAll('#channelList button')]
    .find((b) => b.textContent.includes('#hardchats-test'));
  if (chanBtn) chanBtn.click();
  await sleep(100);
  ws.sent.length = 0;
  ws.push({ type: 'event', seq: 7, user: 'tacitus',
    conversation: 'irc:tacitus:ircd.chat:#hardchats-test',
    event: { id: 'x2', ts: nowSec, type: 'privmsg', channel: '#hardchats-test', nick: 'sniff', text: 'live tacitus line' } });
  ws.push({ type: 'event', seq: 8, user: 'oz',
    conversation: 'irc:oz:ircd.chat:#tcpdirect',
    event: { id: 'x3', ts: nowSec, type: 'privmsg', channel: '#tcpdirect', nick: 'bob', text: 'oz line while viewing tacitus' } });
  await sleep(700);
  check('live tacitus event renders in tacitus view', logText().includes('live tacitus line'));
  check('oz event does not render in tacitus view',
    !logText().includes('oz line while viewing tacitus'));
  check('no mark_read/send issued from tacitus view',
    !ws.sent.some((m) => m.type === 'mark_read' || m.type === 'message' || m.type === 'control'),
    JSON.stringify(ws.sent));

  btn.click();
  await sleep(150);
  check('switch back restores oz view + composer',
    logText().includes('oz view line') && !doc.getElementById('composer').hidden &&
    btn.textContent.includes('oz'), logText());
  w.close();

  let fail = 0;
  for (const [st, name, extra] of results) {
    if (st === 'FAIL') fail++;
    console.log(st + ' ' + name + (extra && st === 'FAIL' ? ' — ' + extra : ''));
  }
  console.log((results.length - fail) + '/' + results.length + ' passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
