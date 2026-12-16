// f24 transport + f32 command ui tests (dec 16, 2026).
//
// the page under test is the real index.html + app.js in jsdom,
// fetch stubbed at both boundaries (same-origin /api/bouncer/*
// and api.casuconsulto.click/bownser/*) and WebSocket stubbed
// with a scriptable fake. covers: token handoff bootstrap, ui
// conversation list (daemon-only channels hidden), recent
// normalization (privmsg/system/topic/dm), live events + unread
// badges, send envelopes, control commands, unknown slash as
// chat, // escape, mark_read, reconnect resume, kv fallback.
// usage: node tests/test-transport.js (exit 0 = all pass)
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
function makePage(opts) {
  opts = opts || {};
  const dom = new JSDOM(indexHtml, {
    url: opts.url || 'https://hardchats.casuconsulto.click/',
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
  w.fetch = async (url, o) => {
    const u = String(url);
    fetches.push(u);
    if (u.includes('/bownser-token')) {
      if (opts.noToken) return reply({ ok: false, error: 'not found' }, 404);
      return reply({ ok: true, token: 'tok123', exp: Date.now() + 3600000,
        apiBase: 'https://api.casuconsulto.click/bownser',
        wsUrl: 'wss://api.casuconsulto.click/bownser/ws' });
    }
    if (u.includes('api.casuconsulto.click/bownser/conversations')) {
      return reply({ ok: true, conversations: [
        { id: 'irc:oz:ircd.chat:#tcpdirect', protocol: 'irc', server: 'ircd.chat', channel: '#tcpdirect', users: 44, topic: 'the topic', ui: true },
        { id: 'irc:oz:ircd.chat:#daemononly', protocol: 'irc', server: 'ircd.chat', channel: '#daemononly', users: 3 },
        { id: 'irc:oz:ircd.chat:alice', protocol: 'irc', server: 'ircd.chat', channel: 'alice', users: 1, dm: true, ui: true },
      ] });
    }
    if (u.includes('api.casuconsulto.click/bownser/status')) {
      return reply({ ok: true, connected: true, nick: 'oz', server: 'ircd.chat' });
    }
    if (u.includes('api.casuconsulto.click/bownser/recent')) {
      const conv = decodeURIComponent(u.split('conversation=')[1].split('&')[0]);
      if (conv.endsWith('#tcpdirect')) return reply({ ok: true, messages: [
        { id: 'e1', ts: nowSec - 60, type: 'topic', channel: '#tcpdirect', nick: 'ircd.chat', target: '#tcpdirect', text: 'the topic' },
        { id: 'e2', ts: nowSec - 50, type: 'join', channel: '#tcpdirect', nick: 'bob', target: '#tcpdirect', text: '' },
        { id: 'e3', ts: nowSec - 40, type: 'privmsg', channel: '#tcpdirect', nick: 'bob', target: '#tcpdirect', text: 'hello from recent', prefix: '@' },
      ] });
      return reply({ ok: true, messages: [] });
    }
    if (u.includes('api.casuconsulto.click/bownser/users')) {
      return reply({ ok: true, users: [{ nick: 'oz', modes: 'o', prefix: '@' }, { nick: 'bob', modes: '', prefix: '' }], count: 2 });
    }
    if (u.includes('api.casuconsulto.click/bownser/history')) {
      return reply({ ok: true, messages: [
        { id: 'h1', ts: nowSec - 86400, type: 'message', channel: '#tcpdirect', nick: 'carol', text: 'old archive line', echo: false },
      ], has_more: false });
    }
    if (u.includes('/messages')) {
      return reply({ ok: true, channels: ['#tcpdirect'], messages: [],
        status: { state: 'online', nick: 'oz' } });
    }
    if (u.includes('/users')) return reply({ ok: true, users: [] });
    return reply({ ok: true });
  };
  const sockets = [];
  w.WebSocket = class FakeWS {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 1;
      this.sent = [];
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
    close() {
      this.readyState = 3;
      if (this.onclose) this.onclose();
    }
    push(env) {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(env) });
    }
  };
  w.eval(appJs);
  return { w, fetches, sockets };
}

(async () => {
  const { w, fetches, sockets } = makePage();
  await sleep(120);
  const doc = w.document;
  const logText = () => doc.getElementById('log').textContent;
  const chanText = () => doc.getElementById('channelList').textContent;

  check('bootstrap uses token handoff, not kv messages',
    fetches.some((u) => u.includes('/bownser-token')) &&
    !fetches.some((u) => u.includes('/api/bouncer/messages')),
    fetches.join(' '));
  check('ui list shows ui conversations only (daemon-only hidden)',
    chanText().includes('#tcpdirect') && chanText().includes('alice') &&
    !chanText().includes('#daemononly'), chanText());
  check('recent rendered normalized: privmsg + join system + topic system',
    logText().includes('hello from recent') &&
    logText().includes('joined') &&
    logText().includes('topic: the topic'), logText());
  check('topic row is system, no mention nick',
    ![...doc.querySelectorAll('#log .msg')].some(
      (r) => r.textContent.includes('topic:') && r.dataset.nick));
  check('status online from daemon status',
    doc.getElementById('statusPill').textContent.includes('online'));
  check('ws connected with subprotocol bearer (token not in url)',
    sockets.length === 1 &&
    sockets[0].protocols[0] === 'bownser.bearer' &&
    sockets[0].protocols[1] === 'tok123' &&
    !sockets[0].url.includes('tok123'), sockets[0] && sockets[0].url);
  check('user list from granular endpoint',
    doc.getElementById('userList').textContent.includes('bob'));

  const ws = sockets[0];
  ws.push({ type: 'hello', seq: 10, user: 'oz',
    status: { nick: 'oz', server: 'ircd.chat', connected: true },
    conversations: [
      { id: 'irc:oz:ircd.chat:#tcpdirect', channel: '#tcpdirect', server: 'ircd.chat', users: 44, topic: 'the topic', ui: true },
      { id: 'irc:oz:ircd.chat:alice', channel: 'alice', server: 'ircd.chat', users: 1, dm: true, ui: true },
    ], mark_read: {} });
  await sleep(20);

  // live event in current + unread in other + new dm
  ws.push({ type: 'event', seq: 11, conversation: 'irc:oz:ircd.chat:#tcpdirect',
    event: { id: 'e4', ts: nowSec, type: 'privmsg', channel: '#tcpdirect', nick: 'bob', text: 'live one' } });
  ws.push({ type: 'event', seq: 12, conversation: 'irc:oz:ircd.chat:alice',
    event: { id: 'e5', ts: nowSec, type: 'privmsg', channel: 'alice', nick: 'alice', text: 'dm hi' } });
  ws.push({ type: 'event', seq: 13, conversation: 'irc:oz:ircd.chat:dave',
    event: { id: 'e6', ts: nowSec, type: 'privmsg', channel: 'dave', nick: 'dave', text: 'new dm' } });
  await sleep(600); // mark_read debounce
  check('live event appended to open conversation', logText().includes('live one'));
  check('unread badge on other conversation', /alice \(1\)/.test(chanText()), chanText());
  check('new dm conversation appears with badge', /dave \(1\)/.test(chanText()), chanText());
  check('mark_read sent for open conversation',
    ws.sent.some((m) => m.type === 'mark_read' &&
      m.conversation === 'irc:oz:ircd.chat:#tcpdirect' && m.event_id === 'e4'),
    JSON.stringify(ws.sent));

  // sends
  const input = doc.getElementById('msgInput');
  const form = doc.getElementById('composer');
  const type = async (v) => {
    input.value = v;
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    await sleep(60);
  };
  ws.sent.length = 0;
  await type('hello ws');
  check('plain message is a ws message envelope',
    ws.sent.some((m) => m.type === 'message' && m.text === 'hello ws' &&
      m.conversation === 'irc:oz:ircd.chat:#tcpdirect'), JSON.stringify(ws.sent));
  check('optimistic pending row rendered', logText().includes('hello ws'));

  ws.sent.length = 0;
  await type('/op bob');
  check('/op is a control envelope + dimmed echo',
    ws.sent.some((m) => m.type === 'control' && m.action === 'op' && m.text === 'bob') &&
    logText().includes('» /op bob'), JSON.stringify(ws.sent));

  ws.sent.length = 0;
  await type('/whois bob');
  check('/whois is a control envelope',
    ws.sent.some((m) => m.type === 'control' && m.action === 'whois' && m.text === 'bob'));
  ws.push({ type: 'event', seq: 14, conversation: 'irc:oz:ircd.chat:#tcpdirect',
    event: { id: 's1', ts: nowSec, type: 'system', channel: '#tcpdirect', nick: 'ircd.chat', text: 'bob is bob@host (Bob)' } });
  await sleep(20);
  check('whois result renders as system row', logText().includes('bob is bob@host'));

  ws.sent.length = 0;
  await type('/unknowncmd hi');
  check('unknown slash stays chat (message envelope, verbatim)',
    ws.sent.some((m) => m.type === 'message' && m.text === '/unknowncmd hi'),
    JSON.stringify(ws.sent));

  ws.sent.length = 0;
  await type('//op bob');
  check('// escapes to literal slash chat',
    ws.sent.some((m) => m.type === 'message' && m.text === '/op bob'),
    JSON.stringify(ws.sent));

  ws.sent.length = 0;
  await type(':np');
  check(':np stays chat',
    ws.sent.some((m) => m.type === 'message' && m.text === ':np'));

  ws.sent.length = 0;
  await type('/topic');
  check('bare /topic shows current topic locally, no send',
    logText().includes('topic: the topic') && ws.sent.length === 0,
    JSON.stringify(ws.sent));

  ws.sent.length = 0;
  await type('/away brb');
  check('/away control envelope',
    ws.sent.some((m) => m.type === 'control' && m.action === 'away' && m.text === 'brb'));

  // archive scrollback over granular history
  const older = [...doc.querySelectorAll('#archiveBar button')]
    .find((b) => b.textContent.includes('load older'));
  if (older) older.click();
  await sleep(80);
  check('load older uses bownser history endpoint',
    fetches.some((u) => u.includes('api.casuconsulto.click/bownser/history')) &&
    logText().includes('old archive line'), fetches.join(' '));

  // reconnect resumes with last_seq
  ws.close();
  await sleep(1300);
  check('reconnect resumes with last_seq',
    sockets.length >= 2 && sockets[sockets.length - 1].url.includes('last_seq=14'),
    sockets.map((s) => s.url).join(' '));
  w.close();

  // kv fallback when token handoff absent
  const fb = makePage({ noToken: true });
  await sleep(150);
  check('token handoff failure falls back to kv polling',
    fb.fetches.some((u) => u.includes('/api/bouncer/messages')) &&
    fb.sockets.length === 0, fb.fetches.join(' '));
  fb.w.close();

  // forced kv
  const kv = makePage({ url: 'https://hardchats.casuconsulto.click/?transport=kv' });
  await sleep(150);
  check('?transport=kv forces kv path (rollback)',
    kv.fetches.some((u) => u.includes('/api/bouncer/messages')) &&
    !kv.fetches.some((u) => u.includes('/bownser-token')));
  kv.w.close();

  let fail = 0;
  for (const [st, name, extra] of results) {
    if (st === 'FAIL') fail++;
    console.log(st + ' ' + name + (extra && st === 'FAIL' ? ' — ' + extra : ''));
  }
  console.log((results.length - fail) + '/' + results.length + ' passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
