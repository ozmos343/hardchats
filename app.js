// bouncer ui — plain js, no framework, no build step.
// f24 transport: ws pubsub + granular reads on the bownser api
// (api.casuconsulto.click/bownser), token handed off from the
// same-origin session (memory only). auth/push/upload-token stay
// same-origin /api/bouncer/* (kv demoted to those + rollback).
// rollback: ?transport=kv (or localStorage hardchatsTransport=kv)
// restores the kv polling path exactly as it was; if the token
// handoff fails at boot the ui falls back to kv on its own and
// says so in the status line, unless ?transport=ws forced it.
'use strict';

const API = '/api/bouncer';
const POLL_VISIBLE_MS = 1750;
const POLL_HIDDEN_MS = 10000;

const $ = (id) => document.getElementById(id);
const loginView = $('loginView'), appView = $('appView');
const loginForm = $('loginForm'), passcodeInput = $('passcode'), loginError = $('loginError');
const channelList = $('channelList'), logEl = $('log'), emptyState = $('emptyState');
const userList = $('userList'), userCount = $('userCount'), userMeta = $('userMeta'), userEmpty = $('userEmpty');
const usersPanel = $('usersPanel'), usersToggle = $('usersToggle');
const composer = $('composer'), msgInput = $('msgInput'), chanLabel = $('chanLabel'), sendBtn = $('sendBtn');
const chatPanel = $('chatPanel'), attachBtn = $('attachBtn'), fileInput = $('fileInput'), attachPreview = $('attachPreview');
const joinForm = $('joinForm'), joinInput = $('joinInput');
const statusPill = $('statusPill'), statusMeta = $('statusMeta'), logoutBtn = $('logoutBtn');
const viewSwitchBtn = $('viewSwitchBtn');
const refreshBtn = $('refreshBtn');
const pushBtn = $('pushBtn'), pushStatus = $('pushStatus');
const ctxMenu = $('ctxMenu');
const archiveBar = $('archiveBar');
const searchBtn = $('searchBtn'), searchPanel = $('searchPanel');
const searchForm = $('searchForm'), searchInput = $('searchInput');
const searchStatus = $('searchStatus'), searchResults = $('searchResults');
const searchMore = $('searchMore');
const scopeCurrent = $('scopeCurrent'), scopeAll = $('scopeAll');
const artViewer = $('artViewer'), artViewerPre = $('artViewerPre'), artViewerClose = $('artViewerClose');

// a conversation is a channel (#chan) or a privmsg partner (a bare
// nick). the server stores both in the same list, so the client
// tells them apart by the #/& prefix — same rule as the api.
function isDm(conv) {
  return typeof conv === 'string' && conv.length > 0 && !conv.startsWith('#') && !conv.startsWith('&');
}

let channels = [];
let current = null;          // current channel name
let lastId = null;           // id of newest message rendered (for ?after=)
let lastTs = 0;
let seenIds = new Set();
let pending = [];            // optimistic own messages awaiting the daemon echo
let pollTimer = null;
let authed = false;
let uploadBusy = false;     // a file upload is in flight — the status line is its, not push's
let sendBusy = false;       // a text+files send is in flight — one atomic send, no re-submit mid-flight
let pendingFiles = [];       // staged attachments: [{file, url, peaks}] — url is the preview object url (images + video), peaks the waveform for audio
let mentionNick = null;      // the mention the composer currently carries, if any — the durable state behind the "nick: " in the box
let describeImages = false;  // image descriptions are opt-in — off by default, persisted
// key versioned dec 13 2026 (oz): the old 'describeImages' key carried
// opt-ins from when describing defaulted on, so existing browsers kept
// describing. v2 starts everyone opted out; describing is opt-in again.
try { describeImages = localStorage.getItem('describeImages.v2') === '1'; } catch { /* no storage */ }
let preserveFilename = false; // keep the original filename on uploads — opt-in, persisted
try { preserveFilename = localStorage.getItem('preserveFilename.v1') === '1'; } catch { /* no storage */ }

// theme/font/palette state is the shared selector's now
// (appearance.js + themes.casuconsulto.click, contract in
// ozmos343/themes): the boot snippet in index.html paints
// data-theme/data-palette/data-font pre-paint, appearance.js adopts
// the legacy hardchats* keys into the casu-theme cookie once and
// mounts the picker in the settings panel. chat code never reads
// or writes theme state — it just renders in whatever vars
// themes.css resolved.
let selfNick = null;         // daemon nick, from the status pill — "you" in the user list
let usersUpdatedAt = null;   // ts of the user-list snapshot currently shown
// channel a notification tap (or a ?channel= link) asked for, applied
// once the app is actually showing a channel list — after login, if
// the tap landed while logged out.
let pendingChannel = null;
try {
  const q = new URLSearchParams(window.location.search).get('channel');
  if (q) pendingChannel = q;
} catch { /* no channel param: first channel wins, as before */ }

// unread (#) affixes (oz, dec 13, 2026): each conversation in the
// list carries a count of chats not seen yet. last-seen is per
// conversation, persisted in localStorage as {ts, id} of the newest
// message accounted for; the count itself is recomputed from the
// api window on every poll sweep, so a reload badges whatever
// arrived while away. first load baselines every listed
// conversation to its newest message — history-on-join is a feature
// (oz likes the backlog being there), it is not "unread". a
// conversation appearing mid-session (a new dm, a fresh join) counts
// from session start instead, so its first message still badges.
// the open conversation never counts while the tab is visible; while
// hidden it accrues, and returning to the tab clears it. own
// messages (nick match — the daemon echo is direction 'in') and
// presence/system noise never count; message/action/notice do.
const UNREAD_TYPES = new Set(['message', 'action', 'notice']);
const sessionStartTs = Date.now();
let lastSeen = {};           // conv -> {ts, id}
try {
  const raw = JSON.parse(localStorage.getItem('hardchatsLastSeen.v1') || '{}');
  if (raw && typeof raw === 'object') lastSeen = raw;
} catch { /* no storage: counts still work for the session */ }
let unreadCounts = {};       // conv -> {n, capped}
let bootstrapConvs = null;   // conversations present at first load
let unreadSweepBusy = false;
let currentHistoryPending = false; // next append batch is the join backlog
let currentNewest = null;    // newest message seen in the open conversation

function saveLastSeen() {
  try { localStorage.setItem('hardchatsLastSeen.v1', JSON.stringify(lastSeen)); } catch { /* no storage */ }
}

// monotonic: last-seen only ever moves forward.
function markSeen(conv, ts, id) {
  if (!conv || !Number.isFinite(ts)) return;
  const prev = lastSeen[conv];
  if (prev && (prev.ts > ts || (prev.ts === ts && prev.id && !id))) return;
  lastSeen[conv] = { ts, id: id || null };
  saveLastSeen();
}

function isCountable(m) {
  if (!m || (m.type && !UNREAD_TYPES.has(m.type))) return false;
  if (m.direction === 'out') return false;
  if (selfNick && m.nick && String(m.nick).toLowerCase() === selfNick) return false;
  return true;
}

// count countable messages after last-seen in an ascending api
// window. capped: the window came back full and even its oldest
// message is unseen, so older unread may exist beyond it — the
// affix says (200+) rather than lying with a precise number.
function countUnread(conv, messages) {
  const seen = lastSeen[conv];
  if (!seen) return { n: 0, capped: false };
  let rest = messages;
  let idFound = false;
  if (seen.id) {
    const idx = messages.findIndex((m) => m.id === seen.id);
    if (idx >= 0) { rest = messages.slice(idx + 1); idFound = true; }
  }
  if (!idFound) rest = messages.filter((m) => m.ts > seen.ts);
  const capped = messages.length >= 200 && !idFound &&
    messages.length > 0 && messages[0].ts > seen.ts;
  return { n: rest.filter(isCountable).length, capped };
}

// the poll only fetches the open conversation, so unread for the
// rest is a sweep: one /messages read per other conversation,
// after=last-seen so the response is just what's new. no backend
// change — the existing api already answers per conversation.
async function sweepUnread() {
  if (transport === 'ws') return bwSweepUnread();
  if (!authed || unreadSweepBusy) return;
  unreadSweepBusy = true;
  try {
    for (const conv of channels) {
      if (conv === current) continue;
      let seen = lastSeen[conv];
      if (!seen && bootstrapConvs && !bootstrapConvs.has(conv)) {
        // appeared mid-session: count from session start, so a new
        // dm's first message badges but pre-session backlog doesn't.
        markSeen(conv, sessionStartTs, null);
        seen = lastSeen[conv];
      }
      if (!seen) {
        // first load: baseline to the newest message, badge nothing.
        const { res, data } = await api('/messages?channel=' +
          encodeURIComponent(conv) + '&limit=200');
        if (res.status === 401 || !data || !data.ok) continue;
        const msgs = data.messages || [];
        const newest = msgs[msgs.length - 1];
        markSeen(conv, newest ? newest.ts : Date.now(), newest ? newest.id : null);
        unreadCounts[conv] = { n: 0, capped: false };
        continue;
      }
      // after=ts-1 when an id is known: the window then includes the
      // last-seen message itself, so counting can slice by position
      // and same-millisecond arrivals after it still count.
      const after = seen.id ? seen.ts - 1 : seen.ts;
      const { res, data } = await api('/messages?channel=' +
        encodeURIComponent(conv) + '&limit=200&after=' + encodeURIComponent(after));
      if (res.status === 401 || !data || !data.ok) continue;
      if (conv === current) continue; // switched into it mid-sweep
      unreadCounts[conv] = countUnread(conv, data.messages || []);
    }
  } finally {
    unreadSweepBusy = false;
  }
  renderChannels();
}

async function api(path, opts) {
  const res = await fetch(API + path, Object.assign({ credentials: 'same-origin' }, opts || {}));
  let data = null;
  try { data = await res.json(); } catch { /* non-json body */ }
  return { res, data };
}

// ------------------------------------------------------- transport --
// one ui, two transports. everything above the transport line
// (rendering, unread, menus, uploads, themes) is shared; the
// functions below are the seam: bootstrap/poll/pollUsers/
// sweepUnread/sendCurrent/fetchArchive branch on `transport`.
let transport = 'ws';
let transportForced = false;
try {
  const q = new URLSearchParams(window.location.search).get('transport');
  const stored = localStorage.getItem('hardchatsTransport');
  if (q === 'kv' || q === 'ws') { transport = q; transportForced = true; }
  else if (stored === 'kv' || stored === 'ws') transport = stored;
} catch { /* defaults stand */ }

let bwToken = null;        // bownser session token, memory only
let bwApiBase = 'https://api.casuconsulto.click/bownser';
let bwWsUrl = 'wss://api.casuconsulto.click/bownser/ws';
let bwServer = 'ircd.chat';
let bwUser = 'oz'; // f27: session user, from hello/status
let viewUser = null; // f31: null = own view; 'tacitus' = read-only mirror
function viewUserName() { return viewUser || bwUser; }
function readOnlyView() { return viewUserName() !== bwUser; }
let bwWs = null;
let bwLastSeq = 0;
let bwHelloSeen = false;
let bwReconnectMs = 1000;
let bwReconnectTimer = null;
let bwRefreshTimer = null;
let bwBootstrapped = false; // unread baseline sweep done (ws mode)
const bwAcks = new Map();   // client_id -> {resolve, reject}
const bwMeta = new Map();   // channel -> {topic, dm, ui}
let bwClientSeq = 0;

// f27 final shape irc:<user>:<server>:<channel>; the pre-f27
// alias irc:<server>:<channel> still parses (daemon hello
// markers / older deploys) so no read-marker loss either way.
function convId(channel) { return 'irc:' + viewUserName() + ':' + bwServer + ':' + channel; }
// owner segment of a final-shape id (irc:<user>:<server>:<channel>);
// legacy alias ids belong to the session user.
function convOwnerOf(id) {
  if (typeof id !== 'string') return null;
  const parts = id.split(':');
  if (parts[0] !== 'irc' || parts.length < 3) return null;
  return parts.length >= 4 ? parts[1] : bwUser;
}
function channelOfConvId(id) {
  if (typeof id !== 'string') return null;
  if (convOwnerOf(id) !== viewUserName()) return null;
  const prefix = 'irc:' + viewUserName() + ':' + bwServer + ':';
  if (id.startsWith(prefix)) return id.slice(prefix.length);
  const legacy = 'irc:' + bwServer + ':';
  return id.startsWith(legacy) ? id.slice(legacy.length) : null;
}

async function bwFetch(path) {
  const res = await fetch(bwApiBase + path, {
    headers: { Authorization: 'Bearer ' + bwToken },
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-json */ }
  return { res, data };
}

// daemon event -> the render shape kv used to store. this is
// _lib.normalizeEvent moved client-side: privmsg is a message,
// ts is seconds, system rows carry synthesized display text,
// echo is direction out. topic stays a system row, never a
// message from the server name.
const BW_SYS = new Set(['join', 'part', 'quit', 'nick', 'mode', 'kick', 'topic', 'system']);
function normalizeDaemonEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  let type = ev.type === 'privmsg' ? 'message' : ev.type;
  if (!['message', 'action', 'join', 'part', 'quit', 'nick', 'mode', 'kick', 'topic', 'notice', 'system'].includes(type)) type = 'message';
  const channel = ev.channel || (type === 'message' || type === 'action' ? ev.nick : null);
  if (!channel) return null;
  const ts = Number(ev.ts) > 0 ? (Number(ev.ts) < 1e11 ? Number(ev.ts) * 1000 : Number(ev.ts)) : Date.now();
  const base = {
    id: ev.id || ('bw-' + ts + '-' + Math.random().toString(36).slice(2, 8)),
    ts, type, channel,
    nick: ev.nick || 'unknown',
    direction: ev.echo ? 'out' : 'in',
  };
  if (BW_SYS.has(type)) {
    const raw = String(ev.text || '').trim();
    const target = ev.target || '';
    let text;
    if (type === 'join') text = 'joined';
    else if (type === 'part') text = raw ? 'left (' + raw + ')' : 'left';
    else if (type === 'quit') text = raw ? 'quit (' + raw + ')' : 'quit';
    else if (type === 'nick') text = (target || raw) ? 'is now known as ' + (target || raw) : 'changed nick';
    else if (type === 'mode') text = raw || 'changed modes';
    else if (type === 'kick') text = target ? (raw ? 'kicked ' + target + ' (' + raw + ')' : 'kicked ' + target) : 'kicked someone';
    else if (type === 'topic') text = raw ? 'topic: ' + raw : 'topic cleared';
    else text = raw;
    if (!text) return null;
    return Object.assign(base, { text });
  }
  const text = String(ev.text == null ? '' : ev.text);
  if (!text.trim()) return null;
  const msg = Object.assign(base, {
    text,
    prefix: (typeof ev.prefix === 'string' && ev.prefix.length === 1 && '~&@%+'.includes(ev.prefix)) ? ev.prefix : '',
  });
  const artLines = sanitizeArtLines(ev.art_lines);
  if (artLines.length) { msg.art_lines = artLines; msg.is_art = true; }
  if (Number(ev.burst_count) > 0) msg.burst_count = Math.floor(Number(ev.burst_count));
  return msg;
}

function bwStatusOf(status) {
  if (!status) return null;
  if (status.server) bwServer = status.server;
  // session user comes from hello / status response user field
  // only — a viewed user's status carries their name (f31).
  return {
    state: status.connected ? 'online' : 'offline',
    nick: status.nick || null,
    server: status.server || null,
    ts: Date.now(),
  };
}

function bwApplyConversations(convs) {
  if (!Array.isArray(convs)) return;
  const ui = [];
  for (const c of convs) {
    if (!c || !c.channel) continue;
    bwMeta.set(c.channel, { topic: c.topic || '', dm: !!c.dm, ui: !!c.ui });
    if (c.server) bwServer = c.server;
    if (c.ui) ui.push(c.channel);
  }
  channels = ui.length ? ui.sort() : (readOnlyView() ? [] : ['#tcpdirect']);
  if (current && !channels.includes(current)) channels = [...channels, current].sort();
  renderChannels();
}

function bwSendEnvelope(obj) {
  return new Promise((resolve, reject) => {
    const clientId = 'hc-' + Date.now().toString(36) + '-' + (++bwClientSeq);
    const timer = setTimeout(() => {
      bwAcks.delete(clientId);
      reject(new Error('send timed out waiting for daemon ack'));
    }, 15000);
    bwAcks.set(clientId, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try {
      bwWs.send(JSON.stringify(Object.assign({ client_id: clientId }, obj)));
    } catch (e) {
      bwAcks.delete(clientId);
      clearTimeout(timer);
      reject(e);
    }
  });
}

async function bwWaitOpen(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (bwWs && bwWs.readyState === 1) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !!(bwWs && bwWs.readyState === 1);
}

// one outbound unit over ws. kind: message|action|notice|join|
// part|close, or control with action. multiline splits per line
// (the kv api used to do this server-side; irc has no multiline).
async function bwSend(kind, text, channel, action) {
  if (!(await bwWaitOpen(5000))) throw new Error('not connected to bownser api');
  if (kind === 'control') {
    await bwSendEnvelope({ type: 'control', conversation: convId(channel), action, text: text || '' });
    return;
  }
  if (kind === 'join' || kind === 'part' || kind === 'close') {
    await bwSendEnvelope({ type: 'control', conversation: convId(channel), action: kind, text: text || '' });
    return;
  }
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) throw new Error('text is required');
  if (lines.length > 20) throw new Error('at most 20 lines per message');
  for (const line of lines) {
    if (line.length > 2000) throw new Error('each line is at most 500 chars');
    await bwSendEnvelope({
      type: 'message', conversation: convId(channel), text: line,
      kind: kind === 'action' ? 'action' : kind === 'notice' ? 'notice' : 'privmsg',
    });
  }
}

function bwOnEnvelope(m) {
  if (!m || typeof m !== 'object') return;
  if (typeof m.seq === 'number' && m.seq > bwLastSeq) bwLastSeq = m.seq;
  switch (m.type) {
    case 'hello': {
      bwHelloSeen = true;
      if (m.user) bwUser = m.user;
      bwReconnectMs = 1000;
      updateViewSwitch();
      if (!readOnlyView()) {
        renderStatus(bwStatusOf(m.status));
        bwApplyConversations(m.conversations);
      }
      // other devices' read markers: seed last-seen so badges
      // agree across phone + laptop.
      if (m.mark_read) {
        for (const [id, eventId] of Object.entries(m.mark_read)) {
          const ch = channelOfConvId(id);
          if (ch && eventId) bwRemoteMarkRead(ch, eventId);
        }
      }
      break;
    }
    case 'event': {
      // f31 mirror: render only in the owner's view.
      if ((m.user || convOwnerOf(m.conversation)) !== viewUserName()) break;
      const msg = normalizeDaemonEvent(m.event);
      if (!msg) break;
      bwOnLiveMessage(msg);
      break;
    }
    case 'users': {
      const ch = channelOfConvId(m.conversation);
      if (ch && ch === current) renderUsers({ users: m.users || [], updatedAt: Date.now() });
      break;
    }
    case 'status':
      if ((m.user || (m.status && m.status.user) || bwUser) === viewUserName()) {
        renderStatus(bwStatusOf(m.status));
      }
      break;
    case 'conversations':
      if ((m.user || bwUser) === viewUserName()) bwApplyConversations(m.conversations);
      break;
    case 'mark_read': {
      const ch = channelOfConvId(m.conversation);
      if (ch && m.event_id) bwRemoteMarkRead(ch, m.event_id);
      break;
    }
    case 'send_state': {
      if (m.state === 'sent') {
        const row = logEl.querySelector('[data-client="' + m.client_id + '"]');
        if (row) row.classList.remove('pending');
      }
      break;
    }
    case 'ack': {
      const p = bwAcks.get(m.client_id);
      if (p) { bwAcks.delete(m.client_id); p.resolve(true); }
      break;
    }
    case 'error': {
      const p = m.client_id && bwAcks.get(m.client_id);
      if (p) { bwAcks.delete(m.client_id); p.reject(new Error(m.error || 'daemon refused')); }
      else if (m.error) setTransientStatus(m.error);
      break;
    }
    case 'resync':
      // replay gap: state refetch, live tail resumes after.
      if (current) switchChannel(current);
      bwRefreshMeta();
      break;
    default:
      break;
  }
}

function bwRemoteMarkRead(ch, eventId) {
  // marker is an event id; without its ts we can only clear the
  // badge when it names the newest thing we have seen there, or
  // record it so countUnread slices by position on next sweep.
  const seen = lastSeen[ch];
  if (seen && seen.id === eventId) return;
  lastSeen[ch] = { ts: seen ? seen.ts : 0, id: eventId };
  saveLastSeen();
  if (unreadCounts[ch] && unreadCounts[ch].n) {
    unreadCounts[ch] = { n: 0, capped: false };
    renderChannels();
  }
}

function bwOnLiveMessage(msg) {
  const ch = msg.channel;
  if (ch === current) {
    if (archive.context) return; // held until back-to-live, as kv poll did
    appendMessages([msg]);
    if (!document.hidden && !readOnlyView()) bwMarkRead(ch, msg.id);
    return;
  }
  if (readOnlyView()) { renderChannels(); return; } // no badges: not oz's unread
  if (!channels.includes(ch)) {
    if (!isDm(ch)) return; // daemon-joined channel not on the ui list: not ours to badge
    channels = [...channels, ch].sort();
  }
  if (bwBootstrapped && isCountable(msg)) {
    const c = unreadCounts[ch] || { n: 0, capped: false };
    c.n++;
    unreadCounts[ch] = c;
  }
  renderChannels();
}

let bwMarkReadTimer = null;
function bwMarkRead(ch, eventId) {
  if (readOnlyView()) return; // f31: never mark tacitus read as oz
  if (transport !== 'ws' || !bwWs || bwWs.readyState !== 1 || !eventId) return;
  if (bwMarkReadTimer) clearTimeout(bwMarkReadTimer);
  bwMarkReadTimer = setTimeout(() => {
    try {
      bwWs.send(JSON.stringify({ type: 'mark_read', conversation: convId(ch), event_id: eventId }));
    } catch { /* reconnect resyncs */ }
  }, 400);
}

function bwConnect() {
  if (!bwToken) return;
  const url = bwWsUrl + (bwLastSeq ? '?last_seq=' + bwLastSeq : '');
  let ws;
  try {
    ws = new WebSocket(url, ['bownser.bearer', bwToken]);
  } catch {
    bwScheduleReconnect();
    return;
  }
  bwWs = ws;
  ws.onmessage = (e) => {
    try { bwOnEnvelope(JSON.parse(e.data)); } catch { /* bad envelope */ }
  };
  ws.onclose = () => {
    if (bwWs === ws) bwWs = null;
    for (const p of bwAcks.values()) p.reject(new Error('connection closed'));
    bwAcks.clear();
    if (authed && transport === 'ws') {
      renderStatus({ state: 'offline', nick: selfNick, server: bwServer, ts: null });
      bwScheduleReconnect();
    }
  };
  ws.onerror = () => { try { ws.close(); } catch { /* already closed */ } };
}

function bwScheduleReconnect() {
  if (bwReconnectTimer) return;
  bwReconnectTimer = setTimeout(() => {
    bwReconnectTimer = null;
    if (authed && transport === 'ws') bwConnect();
  }, bwReconnectMs);
  bwReconnectMs = Math.min(bwReconnectMs * 2, 30000);
}

async function bwRefreshMeta() {
  if (!bwToken) return;
  const view = viewUserName();
  const { res, data } = await bwFetch('/conversations?user=' + encodeURIComponent(view));
  if (res.status === 401) { showLogin(); return; }
  if (view !== viewUserName()) return; // switched mid-flight
  if (data && data.ok) bwApplyConversations(data.conversations);
  const st = await bwFetch('/status?user=' + encodeURIComponent(view));
  if (view !== viewUserName()) return;
  if (st.data && st.data.ok) {
    if (st.data.user) bwUser = st.data.user;
    renderStatus(bwStatusOf({
      connected: st.data.connected, nick: st.data.nick, server: st.data.server,
    }));
  }
}

// f31 view switch: default oz; tacitus view is read-only
// (composer + join hidden, server 403s cross-user writes too).
function updateViewSwitch() {
  if (!viewSwitchBtn) return;
  viewSwitchBtn.hidden = !(authed && transport === 'ws');
  viewSwitchBtn.textContent = readOnlyView()
    ? 'view: ' + viewUserName() + ' (read-only)'
    : 'view: ' + bwUser;
  composer.hidden = readOnlyView();
  joinForm.hidden = readOnlyView();
}
async function setViewUser(user) {
  viewUser = (user && user !== bwUser) ? user : null;
  updateViewSwitch();
  await bwRefreshMeta();
  const target = channels.includes(current) ? current
    : (channels[0] || (readOnlyView() ? null : '#tcpdirect'));
  if (target) switchChannel(target);
  else { current = null; logEl.innerHTML = ''; emptyState.hidden = false; renderChannels(); }
}
if (viewSwitchBtn) {
  viewSwitchBtn.addEventListener('click', () => {
    setViewUser(readOnlyView() ? bwUser : 'tacitus');
  });
}

async function bwLoadRecent(ch) {
  const { res, data } = await bwFetch('/recent?conversation=' +
    encodeURIComponent(convId(ch)) + '&limit=100');
  if (res.status === 401) { showLogin(); return; }
  if (!data || !data.ok || ch !== current) return;
  const msgs = (data.messages || []).map(normalizeDaemonEvent).filter(Boolean);
  appendMessages(msgs);
}

async function bwSweepUnread() {
  if (readOnlyView()) return; // badges/markers are oz's own
  if (unreadSweepBusy) return;
  unreadSweepBusy = true;
  try {
    for (const conv of channels) {
      if (conv === current) continue;
      let seen = lastSeen[conv];
      if (!seen && bootstrapConvs && !bootstrapConvs.has(conv)) {
        markSeen(conv, sessionStartTs, null);
        seen = lastSeen[conv];
      }
      const { res, data } = await bwFetch('/recent?conversation=' +
        encodeURIComponent(convId(conv)) + '&limit=200');
      if (res.status === 401 || !data || !data.ok) continue;
      const msgs = (data.messages || []).map(normalizeDaemonEvent).filter(Boolean);
      if (!seen) {
        const newest = msgs[msgs.length - 1];
        markSeen(conv, newest ? newest.ts : Date.now(), newest ? newest.id : null);
        unreadCounts[conv] = { n: 0, capped: false };
        continue;
      }
      if (conv === current) continue;
      unreadCounts[conv] = countUnread(conv, msgs);
    }
  } finally {
    unreadSweepBusy = false;
    bwBootstrapped = true;
  }
  renderChannels();
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

// log rows: time only for today, "dec 9 14:03:22" for older — the kv
// window already spans days sometimes, and archive scrollback/search
// context definitely does, so a bare clock time would lie by omission.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function fmtMsgTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  const yr = d.getFullYear() !== now.getFullYear() ? ' ' + d.getFullYear() : '';
  return MONTHS[d.getMonth()] + ' ' + d.getDate() + yr + ' ' + fmtTime(ts);
}

function nickColor(nick) {
  // stable hue per nick from the neon trio + amber, hashed, not random.
  const palette = ['#39ff6a', '#22d3ee', '#ff2e88', '#ffb000', '#c9e8cf'];
  let h = 0;
  for (const ch of nick) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

// topic is a system line, not a message: a 332 reply carries the
// server's name (ircd.chat) where a nick would go, and a TOPIC
// change describes the channel, not a chat utterance (oz dec 13:
// right-clicking the topic offered "mention ircd.chat").
const SYS_TYPES = new Set(['join', 'part', 'quit', 'nick', 'mode', 'kick', 'topic', 'system']);
// what a real author nick looks like — server names (ircd.chat)
// contain dots and never match, so rows stored before topic was a
// system type still don't acquire a fake author.
const NICK_RE = /^[A-Za-z0-9_\-\[\]\\`^{}|]{1,32}$/;

// ------------------------------------------------- irc formatting --
// full color everywhere (oz, dec 12, 2026): message bodies carry
// irc formatting codes end to end and render them — live log,
// archive scrollback, search, and the ansi art viewer all go
// through this one parser. it builds spans and text nodes only;
// message content never reaches innerHTML, so a message can never
// inject markup, colored or not.
//
// codes: \x02 bold, \x03 fg[,bg] color (1-2 digits each; a bare
// \x03 resets fg and bg), \x0f reset all, \x11 monospace,
// \x16 reverse fg/bg, \x1d italic, \x1e strike, \x1f underline.
// toggles flip their own flag; color 99 (and anything past the
// mirc 0-15 palette) means "default" for that slot. the palette
// itself is css vars/classes in style.css (.irc-fg-N/.irc-bg-N).
function freshIrcState() {
  return { fg: null, bg: null, bold: false, italic: false, underline: false, strike: false, reverse: false, mono: false };
}

function parseIrc(text) {
  const s = String(text == null ? '' : text);
  const segments = [];
  let state = freshIrcState();
  let buf = '';
  const flush = () => {
    if (buf) segments.push(Object.assign({ text: buf }, state));
    buf = '';
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\x02') { flush(); state.bold = !state.bold; }
    else if (c === '\x1d') { flush(); state.italic = !state.italic; }
    else if (c === '\x1f') { flush(); state.underline = !state.underline; }
    else if (c === '\x1e') { flush(); state.strike = !state.strike; }
    else if (c === '\x16') { flush(); state.reverse = !state.reverse; }
    else if (c === '\x11') { flush(); state.mono = !state.mono; }
    else if (c === '\x0f') { flush(); state = freshIrcState(); }
    else if (c === '\x03') {
      flush();
      // fg[,bg]: 1-2 digits, then an optional comma + 1-2 digits.
      // no digits at all is the bare reset. digits past the code
      // are text ("…\x03456" is color 45 + a literal 6), and a
      // comma with no bg digits after it stays text too.
      let j = i + 1;
      let fg = '';
      while (j < s.length && fg.length < 2 && s[j] >= '0' && s[j] <= '9') fg += s[j++];
      if (!fg) {
        state.fg = null;
        state.bg = null;
      } else {
        const fgN = parseInt(fg, 10);
        state.fg = fgN <= 15 ? fgN : null;
        if (s[j] === ',' && s[j + 1] >= '0' && s[j + 1] <= '9') {
          j++;
          let bg = '';
          while (j < s.length && bg.length < 2 && s[j] >= '0' && s[j] <= '9') bg += s[j++];
          const bgN = parseInt(bg, 10);
          state.bg = bgN <= 15 ? bgN : null;
        }
        i = j - 1;
      }
    } else if ((c < ' ' && c !== '\t') || c === '\x7f') {
      // a stray control byte the api should have stripped: drop it
      // rather than render tofu. tab is alignment; it stays.
      continue;
    } else {
      buf += c;
    }
  }
  flush();
  return segments;
}

// plain-text form: what the message says with formatting removed,
// color digits included in the removal. search matching and the
// viewer width math work in these visible coordinates.
function ircPlainText(text) {
  return parseIrc(text).map((seg) => seg.text).join('');
}

function ircClasses(seg) {
  // reverse swaps the slots; a default slot that gets swapped into
  // view needs its own class, since "no class" would inherit the
  // wrong side's color (the css vars --irc-default-fg/bg name what
  // default means in each surface: theme text/pane in the log,
  // white/black in the viewer).
  let fg = seg.fg;
  let bg = seg.bg;
  if (seg.reverse) { const t = fg; fg = bg; bg = t; }
  const classes = [];
  if (fg !== null) classes.push('irc-fg-' + fg);
  else if (seg.reverse) classes.push('irc-fg-default-bg');
  if (bg !== null) classes.push('irc-bg-' + bg);
  else if (seg.reverse) classes.push('irc-bg-default-fg');
  if (seg.bold) classes.push('irc-b');
  if (seg.italic) classes.push('irc-i');
  if (seg.underline) classes.push('irc-u');
  if (seg.strike) classes.push('irc-s');
  if (seg.mono) classes.push('irc-mono');
  return classes;
}

// one formatted run as a node: a bare text node when unformatted,
// a classed span otherwise. textContent only, always.
function ircSpan(seg, text) {
  const classes = ircClasses(seg);
  if (!classes.length) return document.createTextNode(text);
  const span = document.createElement('span');
  span.className = classes.join(' ');
  span.textContent = text;
  return span;
}

// urls inside one formatted segment: http(s):// and www. become
// anchors that open in a new tab, carrying the segment's classes
// so a colored link stays colored. the href is built only from
// the matched url, so no other scheme can sneak in (no
// javascript:); the regex excludes quotes, angle brackets and
// whitespace. trailing punctuation (.,;:!?) and an unbalanced
// closer stay outside the link — "see https://x.example/a." links
// the url, not the full stop. www. links get an https:// href.
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
function appendLinkified(parent, seg, text) {
  const closers = { ')': '(', ']': '[', '}': '{' };
  let last = 0;
  let m;
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(text)) !== null) {
    let url = m[0];
    while (url.length && /[.,;:!?]/.test(url[url.length - 1])) url = url.slice(0, -1);
    while (url.length) {
      const c = url[url.length - 1];
      const open = closers[c];
      if (!open) break;
      const opens = (url.match(new RegExp('\\' + open, 'g')) || []).length;
      const closes = (url.match(new RegExp('\\' + c, 'g')) || []).length;
      if (closes > opens) url = url.slice(0, -1); else break;
    }
    if (m.index > last) parent.appendChild(ircSpan(seg, text.slice(last, m.index)));
    const a = document.createElement('a');
    a.href = url.startsWith('www.') ? 'https://' + url : url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const classes = ircClasses(seg);
    if (classes.length) a.className = classes.join(' ');
    a.textContent = url;
    parent.appendChild(a);
    const suffix = m[0].slice(url.length);
    if (suffix) parent.appendChild(ircSpan(seg, suffix));
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.appendChild(ircSpan(seg, text.slice(last)));
}

// render a whole formatted body into parent. linkify defaults on
// for chat bodies; the art viewer and search results turn it off
// (the viewer shows just the block; a search row is already one
// big button, and a link inside a button is invalid nesting).
function appendFormatted(parent, text, opts) {
  const linkify = !opts || opts.linkify !== false;
  for (const seg of parseIrc(text)) {
    if (linkify) appendLinkified(parent, seg, seg.text);
    else parent.appendChild(ircSpan(seg, seg.text));
  }
}

// the art block as the ui will render it: strings only, bounded
// the same way the api bounds it, so a malformed archive row can't
// blow up the dom. blank lines and leading spaces are content.
function sanitizeArtLines(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const line of input) {
    if (typeof line !== 'string') continue;
    out.push(line.slice(0, 600));
    if (out.length >= 100) break;
  }
  return out;
}

// --------------------------------------------- ansi art viewer --
// a collapsed art burst renders as its summary row, the body a
// link; tapping it opens the block in place, black ground, exact
// lines, properly colored — just the block, no chrome beyond the
// close ×. fit-to-width: the font size comes from the widest
// visible line, with a floor so a very wide block scrolls
// sideways instead of shrinking to illegibility; tall blocks
// scroll vertically. esc, backdrop tap, or × closes, and focus
// returns to the link that opened it.
let artViewerLines = [];
let artViewerReturnFocus = null;

function visibleColumns(line) {
  // column count of the plain text: wide glyphs (cjk, fullwidth,
  // most emoji) take two cells, combining marks and zero-width
  // joiners take none, tab advances to the next multiple of 8.
  let cols = 0;
  for (const ch of ircPlainText(line)) {
    const cp = ch.codePointAt(0);
    if (ch === '\t') { cols += 8 - (cols % 8); continue; }
    if (cp === 0x200d || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0xfe00 && cp <= 0xfe0f)) continue;
    if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) cols += 2;
    else cols += 1;
  }
  return cols;
}

function fitArtViewer() {
  if (!artViewerPre || !artViewerLines.length) return;
  const cols = Math.max(1, ...artViewerLines.map(visibleColumns));
  // available width for glyphs: the overlay's box (the panel is
  // shrink-to-fit, so measuring the pre would just measure the
  // current font size back), capped at the panel's max-width,
  // minus overlay + pre horizontal padding. jsdom reports 0 for
  // the overlay, so fall back to the viewport width.
  const overlayW = (artViewer && artViewer.clientWidth) || window.innerWidth;
  const avail = Math.max(120, Math.min(overlayW - 24, 1100) - 32);
  // glyph advance as a fraction of font size, measured when the
  // canvas allows it (fonts differ), 0.6em when it doesn't.
  let ratio = 0.6;
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) {
      const fam = window.getComputedStyle
        ? getComputedStyle(artViewerPre).fontFamily : 'monospace';
      ctx.font = '100px ' + fam;
      const w = ctx.measureText('MMMMMMMMMM').width / 10;
      if (w > 30 && w < 90) ratio = w / 100;
    }
  } catch { /* measurement is an optimization, never a blocker */ }
  const fitted = avail / (cols * ratio);
  // cap so a narrow block doesn't render billboard-sized; floor so
  // a wide one scrolls sideways at a readable size instead.
  const size = Math.max(8, Math.min(20, fitted));
  artViewerPre.style.fontSize = size.toFixed(2) + 'px';
}

function openArtViewer(lines, trigger) {
  if (!artViewer || !artViewerPre) return;
  artViewerLines = sanitizeArtLines(lines);
  if (!artViewerLines.length) return;
  artViewerReturnFocus = trigger || document.activeElement;
  artViewerPre.textContent = '';
  artViewerLines.forEach((line, i) => {
    if (i > 0) artViewerPre.appendChild(document.createTextNode('\n'));
    appendFormatted(artViewerPre, line, { linkify: false });
  });
  artViewer.hidden = false;
  artViewerPre.scrollTop = 0;
  artViewerPre.scrollLeft = 0;
  fitArtViewer();
  if (artViewerClose) artViewerClose.focus();
}

function closeArtViewer() {
  if (!artViewer || artViewer.hidden) return;
  artViewer.hidden = true;
  artViewerLines = [];
  const back = artViewerReturnFocus;
  artViewerReturnFocus = null;
  if (back && document.contains(back) && back.focus) back.focus();
}

if (artViewer) {
  artViewer.addEventListener('click', (e) => {
    if (e.target === artViewer) closeArtViewer(); // backdrop tap
  });
  if (artViewerClose) artViewerClose.addEventListener('click', closeArtViewer);
  // capture, so esc closes the viewer and not whatever popover is
  // also listening underneath it.
  document.addEventListener('keydown', (e) => {
    if (artViewer.hidden) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      closeArtViewer();
    } else if (e.key === 'Tab') {
      // aria-modal: keep tab inside the dialog (× and the block).
      const stops = [artViewerClose, artViewerPre].filter(Boolean);
      const i = stops.indexOf(document.activeElement);
      e.preventDefault();
      const next = e.shiftKey
        ? stops[(i <= 0 ? stops.length : i) - 1]
        : stops[(i + 1) % stops.length];
      if (next) next.focus();
    }
  }, true);
  window.addEventListener('resize', () => {
    if (!artViewer.hidden) fitArtViewer();
  });
}

function renderMessage(m) {
  const row = document.createElement('div');
  row.className = 'msg' + (m.type === 'action' ? ' action' : '') + (m.direction === 'out' ? ' out' : '') + (SYS_TYPES.has(m.type) ? ' sys' : '');
  row.dataset.id = m.id;
  // tappable rows: an inbound chat row carries its author's nick, so a
  // tap can mention them. system lines have no one to address, own
  // rows are you, and mentioning yourself is never useful.
  if (m.direction !== 'out' && !SYS_TYPES.has(m.type) && m.nick && m.nick !== selfNick && NICK_RE.test(m.nick)) row.dataset.nick = m.nick;

  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = fmtMsgTime(m.ts);
  const nick = document.createElement('span');
  nick.className = 'nick';
  nick.textContent = m.direction === 'out' ? 'you' : m.nick;
  if (m.direction !== 'out' && !SYS_TYPES.has(m.type)) nick.style.color = nickColor(m.nick);
  const body = document.createElement('span');
  body.className = 'body';
  // the role prefix is stamped on the row by the daemon at receipt, so
  // a message from an op reads @oz — parity with a normal irc client,
  // and the stored row keeps the role its author had when it arrived.
  // system lines stay plain: they describe the change itself.
  const prefix = (m.direction !== 'out' && !SYS_TYPES.has(m.type) && m.prefix) ? m.prefix : '';
  // the body renders through the irc formatting parser: spans and
  // text nodes only, urls linkified per segment, colors intact.
  // an action's "* @nick" head is plain text in front of the
  // formatted body, so codes in the body never recolor the nick.
  const artLines = sanitizeArtLines(m.art_lines);
  if (m.type === 'action') {
    body.appendChild(document.createTextNode(`* ${prefix}${m.nick} `));
    appendFormatted(body, m.text);
  } else if (artLines.length) {
    // a collapsed ansi art burst: the summary body is a link into
    // the in-place viewer. it is a real anchor, so the mention
    // tap handler's closest('a') guard already leaves it alone —
    // tapping art never mentions its author. no linkify inside:
    // the whole body is the link, and links don't nest.
    const link = document.createElement('a');
    link.className = 'art-link';
    link.href = '#';
    link.setAttribute('aria-haspopup', 'dialog');
    link.title = 'view ansi art';
    appendFormatted(link, m.text, { linkify: false });
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openArtViewer(artLines, link);
    });
    body.appendChild(link);
    row.classList.add('art');
  } else {
    appendFormatted(body, m.text);
  }

  // actions are one line, not a nick column plus a body that repeats
  // the handle: "* @nick does the thing", the whole line in the action
  // color. (before this the row read "nick * nick text" — the handle
  // twice.)
  if (m.type === 'action') {
    row.append(ts, body);
  } else if (prefix) {
    const pre = document.createElement('span');
    pre.className = 'mprefix tier-' + (MODE_TIER[prefix] || 'plain');
    pre.textContent = prefix;
    row.append(ts, pre, nick, body);
  } else {
    row.append(ts, nick, body);
  }
  return row;
}

function nearBottom() {
  return logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 80;
}

// opening a conversation lands ready to type (oz, dec 13, 2026) —
// but only where a keyboard isn't an ambush: fine-pointer devices
// get the focus, touch gets the bottom landing without the keyboard
// popping over the log he just opened.
function focusComposer() {
  if (readOnlyView()) return;
  try {
    if (window.matchMedia('(pointer: fine)').matches) msgInput.focus();
  } catch { /* no matchMedia: leave focus alone */ }
}

function appendMessages(msgs) {
  if (!msgs.length) return;
  // the first batch after a switch is the join backlog: baseline it,
  // never badge it, and land at the bottom — opening a conversation
  // shows the latest message, always. later batches stick only when
  // already near the bottom, so reading history is never yanked.
  const historyBatch = currentHistoryPending;
  const stick = historyBatch || nearBottom();
  currentHistoryPending = false;
  let unreadChanged = false;
  for (const m of msgs) {
    if (seenIds.has(m.id)) continue;
    seenIds.add(m.id);
    if (current && m.channel === current) {
      if (!currentNewest || m.ts >= currentNewest.ts) {
        currentNewest = { ts: m.ts, id: m.id };
      }
      if (historyBatch || !document.hidden) {
        markSeen(current, m.ts, m.id);
        if (unreadCounts[current] && unreadCounts[current].n) {
          unreadCounts[current] = { n: 0, capped: false };
          unreadChanged = true;
        }
      } else if (isCountable(m)) {
        const c = unreadCounts[current] || { n: 0, capped: false };
        c.n++;
        unreadCounts[current] = c;
        unreadChanged = true;
      }
    }
    noteRendered(m); // archive dedupe key + scrollback cursor (below)
    lastId = m.id;
    if (m.ts > lastTs) lastTs = m.ts;
    // an inbound message matching something you just sent is the daemon's
    // echo of it, not a second message: drop the optimistic "you" row and
    // render the echo in its place, under the nick that relayed it. the
    // echo is the confirmed copy, so it takes the row's spot.
    // matching is by channel + text only — the echo's timestamp comes
    // from the daemon's clock and can't be trusted to sit near the send
    // time (nov 29: the daemon sent seconds, the echo looked 56 years
    // old, and the old ts-windowed match never fired). the previous
    // version removed the pending row AND skipped the echo, so the
    // message vanished until reload — that was the bug.
    const pi = pending.findIndex((p) => p.channel === m.channel && p.text === m.text);
    if (pi >= 0) {
      const row = logEl.querySelector(`[data-pending="${pending[pi].id}"]`);
      if (row) row.remove();
      pending.splice(pi, 1);
    }
    logEl.appendChild(renderMessage(m));
  }
  emptyState.hidden = logEl.children.length > 0;
  if (stick) logEl.scrollTop = logEl.scrollHeight;
  if (unreadChanged) renderChannels();
}

function renderPending(p) {
  const row = renderMessage({ id: p.id, ts: p.ts, type: p.kind === 'action' ? 'action' : 'message', channel: p.channel, nick: 'you', text: p.text, direction: 'out' });
  row.classList.add('pending');
  row.dataset.pending = p.id;
  logEl.appendChild(row);
  emptyState.hidden = true;
  logEl.scrollTop = logEl.scrollHeight;
}

// a slash command is not a chat message: it renders as a dimmed
// system line — » /np — never as a "you: /np" row. local only, no
// pending id: the daemon never echoes a consumed command back, and
// nothing in the poll path ever removes a row that isn't pending.
function renderCommandEcho(text) {
  const row = document.createElement('div');
  row.className = 'msg sys cmd';
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = fmtTime(Date.now());
  const body = document.createElement('span');
  body.className = 'body';
  body.textContent = '» ' + text;
  row.append(ts, body);
  logEl.appendChild(row);
  emptyState.hidden = true;
  logEl.scrollTop = logEl.scrollHeight;
}

// a local system row (bare /topic answer): same dimmed shape as
// the command echo, no pending id, nothing removes it.
function renderSystemRow(text) {
  const row = document.createElement('div');
  row.className = 'msg sys cmd';
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = fmtTime(Date.now());
  const body = document.createElement('span');
  body.className = 'body';
  body.textContent = text;
  row.append(ts, body);
  logEl.appendChild(row);
  emptyState.hidden = true;
  logEl.scrollTop = logEl.scrollHeight;
}

function renderChannels() {
  channelList.innerHTML = '';
  if (!channels.length) {
    const li = document.createElement('li');
    li.className = 'none';
    li.textContent = 'no channels yet — /join #one';
    channelList.appendChild(li);
    return;
  }
  for (const ch of channels) {
    const li = document.createElement('li');
    if (ch === current) li.className = 'active';
    if (isDm(ch)) li.className += (li.className ? ' ' : '') + 'dm';
    // the row carries its conversation for the right-click menu —
    // the list is rebuilt on every poll, so the menu reads the row,
    // never a stale closure.
    li.dataset.conv = ch;
    const b = document.createElement('button');
    b.type = 'button';
    const name = document.createElement('span');
    name.className = 'chan-name';
    name.textContent = ch;
    b.appendChild(name);
    const unread = unreadCounts[ch];
    if (unread && unread.n > 0) {
      li.className += (li.className ? ' ' : '') + 'unread';
      const affix = document.createElement('span');
      affix.className = 'unread-count';
      affix.textContent = ' (' + unread.n + (unread.capped ? '+' : '') + ')';
      b.appendChild(affix);
      b.setAttribute('aria-label', ch + ', ' + unread.n +
        (unread.capped ? ' or more' : '') + ' unread');
    }
    b.addEventListener('click', () => switchChannel(ch));
    li.appendChild(b);
    channelList.appendChild(li);
  }
}

function renderStatus(status) {
  if (!status) return;
  statusPill.className = 'pill ' + status.state;
  statusPill.textContent = '● ' + status.state;
  if (status.nick) selfNick = status.nick.toLowerCase();
  const bits = [];
  if (status.nick) bits.push(status.nick);
  if (status.server) bits.push(status.server);
  if (status.ts) bits.push('seen ' + Math.max(0, Math.round((Date.now() - status.ts) / 1000)) + 's ago');
  statusMeta.textContent = bits.join(' · ');
}

// the user list, from the separate /users endpoint. this replaces the
// whole list from every response — never an incremental patch — so what
// is on screen is the daemon's last snapshot, or an empty list when
// nothing has been reported yet. a failed poll keeps the old list up
// rather than flashing it away; switching channels clears it first,
// so one channel's users are never shown as another channel's.
const MODE_RANK = { '~': 0, '&': 1, '@': 2, '%': 3, '+': 4, '': 5 };
const MODE_TIER = { '~': 'owner', '&': 'admin', '@': 'op', '%': 'hop', '+': 'voice', '': 'plain' };

function renderUsers(data) {
  const users = (data && Array.isArray(data.users)) ? [...data.users] : [];
  users.sort((a, b) => (MODE_RANK[a.prefix || ''] - MODE_RANK[b.prefix || '']) || a.nick.toLowerCase().localeCompare(b.nick.toLowerCase()));
  usersUpdatedAt = data && data.updatedAt ? data.updatedAt : null;
  userList.innerHTML = '';
  for (const u of users) {
    const li = document.createElement('li');
    const tier = MODE_TIER[u.prefix || ''] || 'plain';
    li.className = 'tier-' + tier + (selfNick && u.nick.toLowerCase() === selfNick ? ' self' : '');
    const pre = document.createElement('span');
    pre.className = 'uprefix';
    pre.textContent = u.prefix || '';
    const name = document.createElement('span');
    name.className = 'uname';
    name.textContent = u.nick;
    li.append(pre, name);
    userList.appendChild(li);
  }
  userCount.textContent = users.length ? `(${users.length})` : '';
  userEmpty.hidden = users.length > 0;
  userMeta.textContent = usersUpdatedAt
    ? 'updated ' + Math.max(0, Math.round((Date.now() - usersUpdatedAt) / 1000)) + 's ago'
    : 'no snapshot yet';
}

async function pollUsers() {
  if (!authed || !current || isDm(current)) return; // a privmsg has no user list
  if (transport === 'ws') {
    const { res, data } = await bwFetch('/users?conversation=' +
      encodeURIComponent(convId(current)));
    if (res.status === 401) { showLogin(); return; }
    if (!data || !data.ok) {
      if (data && data.error) userMeta.textContent = 'user list unavailable';
      return;
    }
    renderUsers({ users: data.users, updatedAt: Date.now() });
    return;
  }
  const { res, data } = await api('/users?channel=' + encodeURIComponent(current));
  if (res.status === 401) { showLogin(); return; }
  // a transient error keeps the old list; a hard error (400/502) says
  // so in the meta line instead of silently showing a stale list as
  // current — a broken /users route should be visible, not invisible.
  if (!data || !data.ok) {
    if (data && data.error) userMeta.textContent = 'user list unavailable';
    return;
  }
  renderUsers(data);
}

function showLogin() {
  authed = false;
  viewUser = null;
  bwToken = null;
  bwHelloSeen = false;
  bwLastSeq = 0;
  bwBootstrapped = false;
  if (bwReconnectTimer) { clearTimeout(bwReconnectTimer); bwReconnectTimer = null; }
  if (bwWs) { const ws = bwWs; bwWs = null; try { ws.close(); } catch { /* closed */ } }
  loginView.hidden = false;
  appView.hidden = true;
  logoutBtn.hidden = true;
  pushBtn.hidden = true;
  closeSearchPanel();
  pushStatus.hidden = true;
  clearPending(); // staged attachments don't survive a logout
  mentionNick = null; // neither does the mention
  dismissGhost(); dismissReply(); completeEnabled = false; completeToggle.checked = false;
  stopPolling();
  updateViewSwitch();
  refreshPasskeyUi();
  passcodeInput.focus();
}

function showApp() {
  authed = true;
  loginView.hidden = true;
  appView.hidden = false;
  logoutBtn.hidden = false;
  updateViewSwitch();
  // on a phone the user list starts collapsed — the log is the point,
  // the list is one tap away on the toggle.
  if (window.matchMedia('(max-width: 700px)').matches) {
    usersPanel.classList.add('collapsed');
    usersToggle.setAttribute('aria-expanded', 'false');
  }
  focusComposer();
  initPush();
  refreshPasskeyUi();
}

async function bootstrap() {
  if (transport === 'ws') {
    const ok = await bootstrapWs();
    if (ok) return;
    if (transportForced) { showLogin(); return; }
    // token handoff or api unreachable at boot: kv fallback,
    // named in the status line once the app is up.
    transport = 'kv';
    bootstrapKv().then(() => setTransientStatus(
      'bownser api unreachable — kv fallback transport (?transport=ws to force)'));
    return;
  }
  return bootstrapKv();
}

async function bootstrapWs() {
  let tok;
  try {
    tok = await api('/bownser-token');
  } catch {
    return false;
  }
  if (tok.res.status === 401) { showLogin(); return true; }
  if (!tok.data || !tok.data.ok || !tok.data.token) return false;
  bwToken = tok.data.token;
  if (tok.data.apiBase) bwApiBase = tok.data.apiBase;
  if (tok.data.wsUrl) bwWsUrl = tok.data.wsUrl;
  let conv;
  try {
    conv = await bwFetch('/conversations');
  } catch {
    return false;
  }
  if (conv.res.status === 401) { showLogin(); return true; }
  if (!conv.data || !conv.data.ok) return false;
  bwApplyConversations(conv.data.conversations);
  if (!bootstrapConvs) bootstrapConvs = new Set(channels);
  const st = await bwFetch('/status');
  if (st.data && st.data.ok) {
    if (st.data.user) bwUser = st.data.user;
    renderStatus(bwStatusOf({
      connected: st.data.connected, nick: st.data.nick, server: st.data.server,
    }));
  }
  showApp();
  syncCompletePrefs(); // f34 opt-in state; fire-and-forget, off until proven
  if (!current && pendingChannel) {
    const target = pendingChannel;
    pendingChannel = null;
    switchChannel(target);
  } else if (!current && channels.length) switchChannel(channels[0]);
  bwConnect();
  sweepUnread();
  startPolling();
  return true;
}

async function bootstrapKv() {
  const { res, data } = await api('/messages');
  if (res.status === 401 || !data || !data.ok) { showLogin(); return; }
  channels = data.channels || [];
  if (!bootstrapConvs) bootstrapConvs = new Set(channels);
  renderStatus(data.status);
  renderChannels();
  showApp();
  // a notification tap / deep link wins over "first channel". if the
  // requested channel isn't in the list yet, switchChannel adds it.
  if (!current && pendingChannel) {
    const target = pendingChannel;
    pendingChannel = null;
    switchChannel(target);
  } else if (!current && channels.length) switchChannel(channels[0]);
  startPolling();
}

async function poll() {
  if (!authed) return;
  if (transport === 'ws') {
    // live tail is the socket; poll is now meta refresh + the
    // recent load after a switch (historyPending marks it).
    await bwRefreshMeta();
    if (current && currentHistoryPending && !archive.context) {
      await bwLoadRecent(current);
    }
    return;
  }
  const q = current ? `?channel=${encodeURIComponent(current)}&limit=100${lastId ? '&after=' + encodeURIComponent(lastId) : ''}` : '';
  const { res, data } = await api('/messages' + q);
  if (res.status === 401) { showLogin(); return; }
  if (!data || !data.ok) return; // transient kv/server error: keep polling
  if (data.channels) {
    channels = data.channels;
    // the conversation on screen stays listed even if the server
    // hasn't caught up with it yet (a /msg send lands in the list a
    // poll behind the switch into it) — the list is the server's,
    // plus wherever you're standing.
    if (current && !channels.includes(current)) channels = [...channels, current].sort();
    renderChannels();
  }
  renderStatus(data.status);
  // in archive context (a search result landed mid-history) live
  // appends would land under the context window with an unmarked gap
  // of days — hold them until back-to-live reloads the kv window.
  if (data.messages && !archive.context) appendMessages(data.messages);
  await sweepUnread();
}

function startPolling() {
  stopPolling();
  if (transport === 'ws') {
    // socket carries the live tail; a slow meta/users refresh
    // covers missed deltas and the status pill's seen-ago.
    const tick = async () => {
      try {
        await bwRefreshMeta();
        await pollUsers();
      } finally {
        pollTimer = setTimeout(tick, document.hidden ? 60000 : 30000);
      }
    };
    pollTimer = setTimeout(tick, 30000);
    return;
  }
  const tick = async () => {
    // a single rejected fetch used to kill the loop outright — the
    // setTimeout below never ran, so the page looked alive (old rows
    // stay up) while nothing new ever arrived, including the user
    // list. the next tick is now scheduled no matter what, so a
    // transient network blip can stale one poll, never the page.
    try {
      await poll();
      await pollUsers();
    } finally {
      pollTimer = setTimeout(tick, document.hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS);
    }
  };
  pollTimer = setTimeout(tick, POLL_VISIBLE_MS);
}

function stopPolling() {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
}

document.addEventListener('visibilitychange', () => {
  // returning to the tab: the open conversation is seen again, so
  // whatever accrued while hidden clears before the poll lands.
  if (!document.hidden && current) {
    if (currentNewest) markSeen(current, currentNewest.ts, currentNewest.id);
    if (unreadCounts[current] && unreadCounts[current].n) {
      unreadCounts[current] = { n: 0, capped: false };
      renderChannels();
    }
  }
  // next tick picks up the new interval; also poll immediately on return.
  if (!document.hidden && authed) poll();
});

function switchChannel(ch) {
  if (!channels.includes(ch)) channels = [...channels, ch].sort();
  current = ch;
  currentHistoryPending = true;
  currentNewest = null;
  // opening a conversation is seeing it: the affix clears now, and
  // the history batch baselines last-seen when it lands.
  if (!document.hidden && !readOnlyView()) unreadCounts[ch] = { n: 0, capped: false };
  lastId = null;
  lastTs = 0;
  seenIds = new Set();
  resetArchive(); // scrollback/search-context state is per conversation
  pending = [];
  clearPending(); // staged attachments belong to the old channel
  mentionNick = null; // so does the mention
  dismissGhost(); dismissReply(); // and any ghost/reply fetched for the old conversation
  updateReplyBtn();
  logEl.innerHTML = '';
  emptyState.hidden = false;
  chanLabel.textContent = ch;
  // a privmsg has no membership list — the user panel hides and the
  // log takes the whole pane; a channel brings it back.
  chatPanel.classList.toggle('no-users', isDm(ch));
  // keep the url honest so a reload, a copy-paste, or a service-worker
  // navigate lands back on this channel, not the first one.
  try {
    const u = new URL(window.location.href);
    u.searchParams.set('channel', ch);
    history.replaceState(null, '', u.toString());
  } catch { /* url sync is best-effort */ }
  renderChannels();
  renderUsers(null); // clear the old channel's list at once; the poll refills it
  logEl.scrollTop = logEl.scrollHeight;
  focusComposer();
  poll();
  pollUsers();
}

// a notification tap on an already-open tab: the service worker tells
// the live page to switch, instead of opening a second tab. if we're
// on the login screen, remember it and apply it after login.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    const d = event.data || {};
    if (d.type !== 'hardchats:open-channel' || !d.channel) return;
    if (!authed) { pendingChannel = d.channel; return; }
    pendingChannel = null;
    switchChannel(d.channel);
    focusComposer();
  });
}

async function sendCurrent(kind, text, channel) {
  if (readOnlyView()) {
    setTransientStatus('read-only ' + viewUserName() + ' view — no send-as');
    return false;
  }
  if (transport === 'ws') {
    try {
      await bwSend(kind, text, channel || current);
      return true;
    } catch (e) {
      alert('send failed: ' + (e && e.message ? e.message : 'unknown error'));
      return false;
    }
  }
  const { res, data } = await api('/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: channel || current, text, kind }),
  });
  if (res.status === 401) { showLogin(); return false; }
  if (!data || !data.ok) {
    alert('send failed: ' + (data && data.error ? data.error : res.status));
    return false;
  }
  return true;
}

// f32 command send: ws mode sends a control event; kv mode sends
// the slash text and the daemon intercepts it (same execution).
// returns true when the daemon accepted it.
async function sendCommand(action, arg, rawText, channel) {
  if (transport === 'ws') {
    try {
      await bwSend('control', arg, channel || current, action);
      return true;
    } catch (e) {
      setTransientStatus(e && e.message ? e.message : 'command failed');
      return false;
    }
  }
  return sendCurrent('message', rawText, channel);
}

// ------------------------------------------------- conversation actions --
// one implementation each for the slash commands and the right-click
// menu, so the two can never drift apart.

// open (or switch to) a privmsg conversation with a nick.
function openDm(nick) {
  switchChannel(nick);
}

// leave a channel: the daemon parts it, the server drops it from the
// list. if it was the one on screen, land on #tcpdirect when it's
// still listed, else the first remaining conversation, else
// #tcpdirect as a home base (the server re-seeds it on the next poll).
async function partChannel(target) {
  const wasCurrent = target === current;
  if (!(await sendCurrent('part', '', target))) return false;
  // a later rejoin starts clean: no stale last-seen badging the backlog.
  delete lastSeen[target]; delete unreadCounts[target]; saveLastSeen();
  channels = channels.filter((c) => c !== target);
  renderChannels();
  if (wasCurrent) {
    if (channels.includes('#tcpdirect')) switchChannel('#tcpdirect');
    else if (channels.length) switchChannel(channels[0]);
    else switchChannel('#tcpdirect');
  }
  return true;
}

// close a privmsg conversation: no irc traffic (you can't part a
// query), just drop it from the list. same landing rules as part.
async function closeConversation(nick) {
  const wasCurrent = nick === current;
  if (!(await sendCurrent('close', '', nick))) return false;
  delete lastSeen[nick]; delete unreadCounts[nick]; saveLastSeen();
  channels = channels.filter((c) => c !== nick);
  renderChannels();
  if (wasCurrent) {
    if (channels.includes('#tcpdirect')) switchChannel('#tcpdirect');
    else if (channels.length) switchChannel(channels[0]);
    else switchChannel('#tcpdirect');
  }
  return true;
}

// the composer is a textarea now: enter sends, shift+enter adds a
// line. a multiline send goes to the api as one post and comes back as
// one outbox item per line, so the optimistic rows are per line too —
// same split the api applies (trim, drop empties), so each row matches
// exactly one daemon echo and the pending-match logic stays per line.
function autoGrow() {
  msgInput.style.height = 'auto';
  msgInput.style.height = Math.min(msgInput.scrollHeight, 132) + 'px';
}

// the send button is only usable when there's something to send —
// text in the box, or a staged file. otherwise it's darkened and
// untappable, so it can't be hit by accident on an empty composer.
function updateSendState() {
  sendBtn.disabled = sendBusy || !(msgInput.value.trim() || pendingFiles.length);
}

msgInput.addEventListener('input', autoGrow);
msgInput.addEventListener('input', updateSendState);

// ------------------------------------------------- slash popup -------
// typing "/" as the very first character of the composer opens a
// command picker above the input; it filters by prefix while the
// command-name token is still being typed (no space yet), and a tap
// or enter/tab drops "/cmd " into the box, ready for its argument.
//
// the registry below is the one place the command list lives for the
// popup. the send handler further down still pattern-matches the
// literals (/join, /msg, /part, /me each have their own semantics,
// and /ai + /np ride the generic single-line slash fallthrough to
// the daemon), so the two are paired by comment, both ways: adding a
// command here without a handler branch (or a daemon that eats it)
// makes the popup promise something that sends as a raw command, and
// adding a handler branch without a row here hides it from the
// picker. keep them in step.
const SLASH_COMMANDS = [
  { name: 'ai', usage: '/ai <question>', description: 'deprecated — mentions tacitus in this channel instead' },
  { name: 'np', usage: '/np', description: 'now playing' },
  { name: 'me', usage: '/me <action>', description: 'send an action' },
  { name: 'msg', usage: '/msg <nick> <message>', description: 'dm a nick' },
  { name: 'join', usage: '/join #channel', description: 'join a channel' },
  { name: 'part', usage: '/part [#channel]', description: 'leave this channel, or close this dm' },
  { name: 'topic', usage: '/topic [new topic]', description: 'show or set the channel topic' },
  { name: 'op', usage: '/op <nick>', description: 'give channel operator' },
  { name: 'deop', usage: '/deop <nick>', description: 'take channel operator' },
  { name: 'voice', usage: '/voice <nick>', description: 'give voice' },
  { name: 'devoice', usage: '/devoice <nick>', description: 'take voice' },
  { name: 'kick', usage: '/kick <nick> [reason]', description: 'kick a nick from this channel' },
  { name: 'ban', usage: '/ban <nick|mask>', description: 'ban a nick or mask' },
  { name: 'unban', usage: '/unban <nick|mask>', description: 'lift a ban' },
  { name: 'mode', usage: '/mode [#chan] <+modes> [args]', description: 'set channel or user modes' },
  { name: 'invite', usage: '/invite <nick> [#chan]', description: 'invite a nick to a channel' },
  { name: 'whois', usage: '/whois <nick>', description: 'whois a nick — answer lands here' },
  { name: 'nick', usage: '/nick <newnick>', description: 'change your nick' },
  { name: 'notice', usage: '/notice <nick> <message>', description: 'send a notice' },
  { name: 'away', usage: '/away [message]', description: 'mark yourself away' },
  { name: 'back', usage: '/back', description: 'clear away' },
  { name: 'quote', usage: '/quote <raw irc line>', description: 'send a raw irc line' },
];

const slashPopup = $('slashPopup');
let slashOpen = false;
let slashItems = [];          // registry rows matching the typed prefix
let slashIndex = 0;           // highlighted row within slashItems
let slashDismissedFor = null; // composer value esc/outside-tap dismissed at

// the command-name token being typed, or null when the popup has no
// business open: "/" must be the first character of the raw value (so
// a tapped mention in front — "nick: /…" — never opens it; the
// mention is stripped for command detection at send time, but the
// picker only reads the raw box), and once a space lands the token
// is done and the argument phase belongs to plain typing + enter.
function slashToken(value) {
  if (!value.startsWith('/')) return null;
  const token = value.slice(1);
  return /\s/.test(token) ? null : token;
}

function filterSlashCommands(token) {
  const t = token.toLowerCase();
  return SLASH_COMMANDS.filter((c) => c.name.startsWith(t));
}

// pure popup state for a composer value: open only in the token, with
// at least one match, and not dismissed at exactly this value (esc
// stays dismissed until the text changes). enter intercepts exactly
// when this says open — a full command with args has a space in it,
// so slashToken is null, the popup is closed, and enter sends.
function slashPopupState(value, dismissedFor) {
  const token = slashToken(value);
  if (token === null || value === dismissedFor) return { open: false, items: [] };
  const items = filterSlashCommands(token);
  return { open: items.length > 0, items };
}

function renderSlashPopup() {
  slashPopup.innerHTML = '';
  slashItems.forEach((cmd, i) => {
    const row = document.createElement('button');
    row.type = 'button'; // inside the composer form — never a submit
    row.className = 'slash-row' + (i === slashIndex ? ' active' : '');
    row.id = 'slash-opt-' + cmd.name;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(i === slashIndex));
    const usage = document.createElement('span');
    usage.className = 'slash-usage';
    usage.textContent = cmd.usage;
    const desc = document.createElement('span');
    desc.className = 'slash-desc';
    desc.textContent = cmd.description;
    row.append(usage, desc);
    // pointerdown, not click: it lands before the textarea loses
    // focus (and before the outside-tap dismissal below), and
    // preventDefault keeps focus + caret in the composer on touch.
    row.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      acceptSlashCommand(cmd);
    });
    row.addEventListener('pointerover', () => {
      if (slashIndex !== i) { slashIndex = i; renderSlashPopup(); }
    });
    slashPopup.appendChild(row);
  });
  slashPopup.hidden = !slashOpen;
  msgInput.setAttribute('aria-expanded', String(slashOpen));
  if (slashOpen && slashItems[slashIndex]) {
    msgInput.setAttribute('aria-activedescendant', 'slash-opt-' + slashItems[slashIndex].name);
    const active = slashPopup.children[slashIndex];
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  } else {
    msgInput.removeAttribute('aria-activedescendant');
  }
}

function closeSlashPopup() {
  slashOpen = false;
  slashItems = [];
  renderSlashPopup();
}

function updateSlashPopup() {
  // any text change lifts an esc/outside dismissal; the same value
  // re-rendered (focus, channel switch) does not reopen it.
  if (slashDismissedFor !== null && msgInput.value !== slashDismissedFor) slashDismissedFor = null;
  const state = slashPopupState(msgInput.value, slashDismissedFor);
  slashOpen = state.open;
  slashItems = state.items;
  slashIndex = 0; // first match highlighted on every filter change
  renderSlashPopup();
}

function dismissSlashPopup() {
  slashDismissedFor = msgInput.value;
  closeSlashPopup();
}

// a pick replaces the whole box with "/cmd " — trailing space even
// for /np and /part, which take no required argument: uniform, the
// submit handler trims before matching, and the space leaves room
// for the optional forms (/part #chan, /np true) without retyping.
function acceptSlashCommand(cmd) {
  if (!cmd) return;
  mentionNick = null; // the box is a command now; no mention rides along
  msgInput.value = '/' + cmd.name + ' ';
  slashDismissedFor = null;
  closeSlashPopup();
  autoGrow();
  updateSendState();
  msgInput.focus();
  msgInput.setSelectionRange(msgInput.value.length, msgInput.value.length);
}

msgInput.addEventListener('input', updateSlashPopup);
// a tap anywhere else dismisses — pointerdown so it beats the log's
// mention tap and the send button's click (which still sends).
document.addEventListener('pointerdown', (e) => {
  if (!slashOpen) return;
  const path = e.composedPath ? e.composedPath() : [e.target];
  if (!path.includes(slashPopup) && e.target !== msgInput) dismissSlashPopup();
});

msgInput.addEventListener('keydown', (e) => {
  if (slashOpen && slashItems.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      slashIndex = (slashIndex + step + slashItems.length) % slashItems.length;
      renderSlashPopup();
      return;
    }
    // enter/tab accept the highlighted command while the popup is
    // open — enter never sends from inside the command-name token,
    // even when the token already spells a whole command (/np):
    // the first enter completes it to "/np ", the second sends.
    // with args typed ("/me waves") the popup is already closed
    // and enter sends, as always.
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
      e.preventDefault();
      acceptSlashCommand(slashItems[slashIndex]);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      dismissSlashPopup();
      return;
    }
  }
  // f34 slice 2 reply: ctrl+. suggests a whole reply on an empty
  // composer and accepts a shown suggestion (deliberate key, not
  // tab/enter — those never accept a whole reply). ctrl+space was
  // rejected: macos input-source switching eats it; alt+space is
  // the windows window menu. esc dismisses the reply card first.
  if (e.key === '.' && e.ctrlKey && !e.metaKey && !e.altKey) {
    if (replyState === 'suggestion') {
      e.preventDefault();
      acceptReply();
      return;
    }
    if (replyEligible() || replyState === 'empty') {
      e.preventDefault();
      fetchReply();
      return;
    }
  }
  if (e.key === 'Escape' && replyState !== 'idle') {
    e.preventDefault();
    dismissReply();
    return;
  }
  // f34 ghost: tab accepts (slash popup above keeps priority),
  // esc dismisses. enter still sends exactly as before.
  if (e.key === 'Tab' && ghostTextShown) {
    e.preventDefault();
    acceptGhost();
    return;
  }
  if (e.key === 'Escape' && ghostTextShown) {
    e.preventDefault();
    dismissGhost();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    composer.requestSubmit();
  }
});


// ---------------------------------------------- f34 ghost autocomplete --
// inline ghost text from POST /complete on the bownser api: the
// daemon retrieves the session user's own past messages and asks
// a local model (lfm2 via 343-harness) for the continuation.
// opt-in, default off, persisted server-side per user (settings
// toggle); the client gate mirrors the server prefs, so off =
// no requests at all. acceptance only edits the composer, never
// sends: tab on desktop, accept chip tap on phone (no tab key).
// esc dismisses and sticks at the same text; continued typing
// dismisses the shown ghost and a fresh pause may fetch a new
// one. debounce ~150ms, abort + sequence guard on keystroke so
// stale responses never render. slash popup keeps tab priority.
const ghostMirror = $('ghostMirror');
const ghostChip = $('ghostChip');
const completeToggle = $('completeToggle');
let completeEnabled = false;   // mirrors server prefs; off until proven on
let ghostTextShown = '';       // completion currently rendered
let ghostFor = null;           // composer value the ghost belongs to
let ghostDismissedFor = null;  // value esc dismissed at
let ghostTimer = null;
let ghostSeq = 0;
let ghostAbort = null;

function clearGhost() {
  ghostTextShown = '';
  ghostFor = null;
  if (ghostMirror) ghostMirror.textContent = '';
  if (ghostChip) ghostChip.hidden = true;
  const wrap = msgInput.closest('.input-wrap');
  if (wrap) wrap.classList.remove('ghost-on');
}

function renderGhost(prefix, completion) {
  ghostTextShown = completion;
  ghostFor = prefix;
  const typed = document.createElement('span');
  typed.textContent = prefix;
  const ghost = document.createElement('span');
  ghost.className = 'ghost-text';
  ghost.textContent = completion;
  ghostMirror.textContent = '';
  ghostMirror.append(typed, ghost);
  ghostMirror.scrollTop = msgInput.scrollTop;
  ghostChip.hidden = false;
  const wrap = msgInput.closest('.input-wrap');
  if (wrap) wrap.classList.add('ghost-on');
}

function ghostEligible(prefix) {
  return completeEnabled && transport === 'ws' && !!bwToken &&
    !readOnlyView() && !!current && !slashOpen &&
    prefix.length >= 3 && !prefix.includes('\n') &&
    !prefix.trimStart().startsWith('/') &&
    prefix !== ghostDismissedFor &&
    msgInput.selectionStart === prefix.length &&
    msgInput.selectionEnd === prefix.length;
}

function scheduleGhost() {
  if (ghostTimer) clearTimeout(ghostTimer);
  const prefix = msgInput.value;
  if (!ghostEligible(prefix)) return;
  ghostTimer = setTimeout(() => { fetchGhost(prefix); }, 150);
}

async function fetchGhost(prefix) {
  if (msgInput.value !== prefix || !ghostEligible(prefix)) return;
  const seq = ++ghostSeq;
  if (ghostAbort) ghostAbort.abort();
  ghostAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let data = null;
  try {
    const res = await fetch(bwApiBase + '/complete', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + bwToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        conversation: convId(current), prefix, mode: 'inline',
      }),
      signal: ghostAbort ? ghostAbort.signal : undefined,
    });
    if (!res.ok) return; // 429/down: typing never errors visibly
    data = await res.json();
  } catch {
    return; // aborted or offline: no ghost, no noise
  }
  // sequence guard + the text moved on: stale ghost never renders
  if (seq !== ghostSeq || msgInput.value !== prefix) return;
  if (data && data.ok && typeof data.completion === 'string' && data.completion) {
    renderGhost(prefix, data.completion);
  }
}

function acceptGhost() {
  if (!ghostTextShown || msgInput.value !== ghostFor) return false;
  msgInput.value = ghostFor + ghostTextShown;
  clearGhost();
  ghostDismissedFor = null;
  autoGrow();
  updateSendState();
  reconcileMention();
  msgInput.focus();
  msgInput.setSelectionRange(msgInput.value.length, msgInput.value.length);
  scheduleGhost(); // chain: a pause after accepting may offer more
  return true;
}

function dismissGhost() {
  ghostDismissedFor = msgInput.value;
  ghostSeq++; // in-flight response is stale now
  if (ghostAbort) ghostAbort.abort();
  if (ghostTimer) clearTimeout(ghostTimer);
  clearGhost();
}

msgInput.addEventListener('input', () => {
  // typing dismisses a shown/loading reply suggestion outright
  if (replyState !== 'idle') dismissReply();
  updateReplyBtn();
  // typing dismisses the shown ghost; a new pause refetches
  if (ghostTextShown && msgInput.value !== ghostFor) clearGhost();
  if (ghostDismissedFor !== null && msgInput.value !== ghostDismissedFor) {
    ghostDismissedFor = null;
  }
  ghostSeq++;
  if (ghostAbort) ghostAbort.abort();
  scheduleGhost();
});
msgInput.addEventListener('scroll', () => {
  if (ghostMirror) ghostMirror.scrollTop = msgInput.scrollTop;
});
// pointerdown, not click: lands before focus leaves the composer
// on touch, same as slash rows.
ghostChip.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  acceptGhost();
});

// ------------------------------------------- f34 whole-reply suggestion --
// slice 2: empty composer + ✦ reply chip (phone) or ctrl+. asks
// the daemon for one whole suggested reply. context is assembled
// server-side (recent ring + archive, own conversation only) —
// the client sends no transcript. the suggestion renders as a
// card above the composer, distinct from ghost text, and only a
// deliberate act takes it: use-reply tap or ctrl+. again. tab and
// enter never accept it; esc, typing, the ×, a conversation
// switch, logout, or opting out dismisses and cancels in-flight.
// the model leg takes seconds, so loading is a labeled spinner
// card, not a silent wait. acceptance only edits the composer.
const replyBtn = $('replyBtn');
const replyCard = $('replyCard');
const replyText = $('replyText');
const replyUse = $('replyUse');
const replyDismiss = $('replyDismiss');
const replySpinner = $('replySpinner');
let replyState = 'idle'; // idle | loading | suggestion | empty
let replySuggestion = '';
let replySeq = 0;
let replyAbort = null;

function replyEligible() {
  return completeEnabled && transport === 'ws' && !!bwToken &&
    !readOnlyView() && !!current && msgInput.value === '' &&
    replyState === 'idle';
}

function updateReplyBtn() {
  if (replyBtn) replyBtn.hidden = !replyEligible();
}

function renderReplyCard(state, text) {
  replyState = state;
  replyText.textContent = text;
  replySpinner.hidden = state !== 'loading';
  replyUse.hidden = state !== 'suggestion';
  replyCard.hidden = state === 'idle';
  updateReplyBtn();
}

function dismissReply() {
  replySeq++; // in-flight response is stale now
  if (replyAbort) replyAbort.abort();
  replySuggestion = '';
  renderReplyCard('idle', '');
}

async function fetchReply() {
  if (replyState === 'loading' || replyState === 'suggestion') return;
  if (!completeEnabled || transport !== 'ws' || !bwToken ||
      readOnlyView() || !current || msgInput.value !== '') return;
  const conversation = convId(current);
  const seq = ++replySeq;
  if (replyAbort) replyAbort.abort();
  replyAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
  renderReplyCard('loading', 'suggesting a reply… (local model, a few seconds)');
  let data = null;
  try {
    const res = await fetch(bwApiBase + '/complete', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + bwToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ conversation, prefix: '', mode: 'reply' }),
      signal: replyAbort ? replyAbort.signal : undefined,
    });
    data = await res.json().catch(() => null);
    if (!res.ok && !(data && data.reason)) data = { reason: 'rate_limited' };
  } catch {
    if (seq !== replySeq) return; // dismissed while in flight
    renderReplyCard('empty', 'no suggestion — the local model timed out or is down');
    return;
  }
  // stale guard: dismissed, switched conversation, or typed meanwhile
  if (seq !== replySeq || convId(current) !== conversation ||
      msgInput.value !== '') return;
  if (data && data.ok && typeof data.completion === 'string' && data.completion) {
    replySuggestion = data.completion;
    renderReplyCard('suggestion', data.completion);
    return;
  }
  const reason = data && data.reason;
  renderReplyCard('empty',
    reason === 'no_context'
      ? 'no suggestion — not enough recent conversation here yet'
      : reason === 'rate_limited'
        ? 'no suggestion — rate limited, give it a minute'
        : reason === 'disabled' || reason === 'kill_switch'
          ? 'no suggestion — autocomplete is off'
          : 'no suggestion — the local model timed out or is down');
}

function acceptReply() {
  if (replyState !== 'suggestion' || !replySuggestion) return false;
  msgInput.value = replySuggestion;
  replySuggestion = '';
  renderReplyCard('idle', '');
  autoGrow();
  updateSendState();
  reconcileMention();
  msgInput.focus();
  msgInput.setSelectionRange(msgInput.value.length, msgInput.value.length);
  // no ghost chaining: a whole reply is a finished message to
  // edit, not a prefix begging a continuation.
  return true;
}

// pointerdown, not click: lands before focus leaves the composer
// on touch, same as the ghost chip and slash rows.
replyBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  fetchReply();
});
replyUse.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  acceptReply();
});
replyDismiss.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  dismissReply();
});

async function syncCompletePrefs() {
  if (!bwToken || transport !== 'ws') return;
  try {
    const res = await fetch(bwApiBase + '/complete/prefs', {
      headers: { Authorization: 'Bearer ' + bwToken },
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || !data.ok) return;
    completeEnabled = !!data.enabled && !!data.available;
    completeToggle.checked = !!data.enabled;
    completeToggle.disabled = !data.available;
    if (!completeEnabled) { clearGhost(); dismissReply(); }
    updateReplyBtn();
  } catch { /* prefs unreachable: stays off, typing unaffected */ }
}

completeToggle.addEventListener('change', async () => {
  const want = completeToggle.checked;
  if (!bwToken || transport !== 'ws') {
    completeToggle.checked = completeEnabled;
    setTransientStatus('typing autocomplete needs the ws transport (bownser api)');
    return;
  }
  try {
    const res = await fetch(bwApiBase + '/complete/prefs', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + bwToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled: want }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) throw new Error('prefs refused');
    completeEnabled = !!data.enabled && !!data.available;
    completeToggle.checked = !!data.enabled;
    if (!completeEnabled) { clearGhost(); dismissReply(); }
    updateReplyBtn();
    if (completeEnabled) scheduleGhost();
  } catch {
    completeToggle.checked = completeEnabled;
    setTransientStatus('could not save autocomplete preference');
  }
});

// ------------------------------------------------------- tap to mention --
// every message row is tappable: tap one and its author lands in the
// composer as a mention ("nick: "). one mention at a time, held in
// mentionNick — the durable state — and rendered into the box from
// that state; tapping another row replaces it, never stacks. the
// mention is parsed back out of the text too (a leading "word: " is
// the mention slot), so the box and the state can't drift apart: the
// state says what the mention IS, the text shows it.
function mentionPrefix(nick) { return nick + ': '; }

function stripMention(text, nick) {
  const prefix = mentionPrefix(nick);
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

function stripLeadingMention(text) {
  // any leading "word: " is a mention, whoever put it there — a
  // hand-typed "bob: hi" gets replaced just like a tapped one, so a
  // tap never stacks a second mention onto the first.
  return text.replace(/^[^\s:]+:\s?/, '');
}

function setMention(nick) {
  if (!nick || !current || isDm(current)) return; // mentioning the one person in a dm is noise
  const body = stripLeadingMention(msgInput.value);
  // a slash command and a mention don't mix — leave the command alone.
  if (body.trimStart().startsWith('/')) return;
  mentionNick = nick;
  msgInput.value = mentionPrefix(nick) + body;
  autoGrow();
  updateSendState();
  msgInput.focus();
  msgInput.setSelectionRange(msgInput.value.length, msgInput.value.length);
}

function reconcileMention() {
  // the box is editable: if the text no longer starts with the mention
  // prefix, the user deleted it by hand and the state goes with it.
  if (mentionNick && !msgInput.value.startsWith(mentionPrefix(mentionNick))) mentionNick = null;
}

msgInput.addEventListener('input', reconcileMention);

logEl.addEventListener('click', (e) => {
  if (e.target.closest('a')) return; // links follow the link, not a mention
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return; // selecting text is not a tap
  const row = e.target.closest('.msg');
  const nick = row && row.dataset.nick;
  if (!nick) return;
  setMention(nick);
});

composer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (readOnlyView()) return;
  closeSlashPopup();
  dismissGhost();
  if (!current) return;
  if (sendBusy) return; // one send at a time — a second enter mid-upload waits, it doesn't eat the new text
  const channel = current; // the send belongs to the channel it was typed in, even if he switches mid-upload
  const raw = msgInput.value.trim();
  if (!raw && !pendingFiles.length) return;
  msgInput.value = '';
  autoGrow();
  updateSendState();
  // the mention is spent on send either way — the composer clears.
  // commands are detected on the text with the mention stripped, so a
  // tapped mention in front of "/join #x" doesn't break the command;
  // plain messages keep the mention, where it IS the address.
  const mention = mentionNick;
  mentionNick = null;
  const body = mention ? stripMention(raw, mention) : raw;

  // any send with staged files uploads them first and sends their
  // messages — image first, then the text or command — so enter
  // always cleans the input area out. a failed file comes back into
  // the composer for retry. sendBusy stays set until the whole send
  // is done.
  const hasFiles = pendingFiles.length > 0;
  if (hasFiles) { sendBusy = true; updateSendState(); }
  try {
    if (hasFiles) {
      const items = await uploadPendingFiles();
      await sendFileTexts(items, channel);
    }
    if (!raw) return;
    // slash commands are single-line only: a multiline paste starting
    // with /join is a message, not a command. the picker registry
    // (SLASH_COMMANDS, up by the composer) lists exactly the commands
    // handled here plus /ai and /np on the generic fallthrough —
    // keep the two in step.
    if (!body.includes('\n') && body.startsWith('/join ')) {
      const ch = body.slice(6).trim();
      if (!ch) return;
      const target = ch.startsWith('#') || ch.startsWith('&') ? ch : '#' + ch;
      if (await sendCurrent('join', '', target)) switchChannel(target);
      return;
    }
    if (!body.includes('\n') && body.startsWith('/msg ')) {
      const m = body.match(/^\/msg\s+(\S+)\s+([\s\S]+)$/);
      const nick = m && m[1];
      const text = m && m[2] ? m[2].trim() : '';
      if (!nick || !text) {
        setTransientStatus('usage: /msg <nick> <message>');
        return;
      }
      if (nick.startsWith('#') || nick.startsWith('&')) {
        setTransientStatus('/msg is for nicks — /join #chan to join a channel.');
        return;
      }
      // open the conversation first, then send into it as a dm: the
      // outbox item carries the bare nick as its channel, and the
      // daemon privmsgs it with no further changes.
      openDm(nick);
      if (await sendCurrent('message', text, nick)) {
        const optimistic = { id: 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), ts: Date.now(), channel: nick, text, kind: 'message' };
        pending.push(optimistic);
        renderPending(optimistic);
      }
      return;
    }
    if (!body.includes('\n') && /^\/part(?:\s+(.+))?$/.test(body)) {
      const arg = (body.match(/^\/part(?:\s+(.+))?$/) || [])[1];
      const target = arg ? arg.trim() : current;
      if (!target) return;
      // in a privmsg, /part closes the conversation — there is no irc
      // part for a query. with an argument, the target decides: a
      // channel is parted, a nick is closed.
      if (isDm(target)) await closeConversation(target);
      else await partChannel(target);
      return;
    }
    // f32 known commands: control events over ws, slash text over
    // kv (daemon intercepts either way). dimmed echo, never a
    // "you: /op" chat row. bare /topic shows the current topic
    // locally; results (whois/away) land as system rows.
    if (!body.includes('\n')) {
      const cmd = body.match(/^\/(op|deop|voice|devoice|kick|ban|unban|mode|invite|whois|nick|notice|away|back|quote|topic)(?:\s+([\s\S]*))?$/i);
      if (cmd) {
        const action = cmd[1].toLowerCase();
        const arg = (cmd[2] || '').trim();
        if (action === 'topic' && !arg) {
          const meta = bwMeta.get(channel);
          renderCommandEcho(body);
          renderSystemRow('topic: ' + ((meta && meta.topic) || '(no topic set)'));
          return;
        }
        if (await sendCommand(action, arg, body, channel)) renderCommandEcho(body);
        return;
      }
      // // escapes to a literal leading slash chat message.
      if (body.startsWith('//')) {
        const text = body.slice(1);
        if (await sendCurrent('message', text, channel)) {
          const optimistic = { id: 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), ts: Date.now(), channel, text, kind: 'message' };
          pending.push(optimistic);
          renderPending(optimistic);
        }
        return;
      }
    }
    // any other single-line slash command (/np, /np true, /foo):
    // still sent exactly as before — the daemon consumes the ones
    // it knows (/ai, /np), unknown slash is chat — but rendered
    // locally as a command echo (» /np), never as a "you: /np"
    // chat row. /me stays an action, as before.
    if (!body.includes('\n') && body.startsWith('/') && !body.startsWith('/me ')) {
      if (await sendCurrent('message', body)) renderCommandEcho(body);
      return;
    }
    // plain message: text goes out after the files — image first,
    // then text.
    let kind = 'message';
    let text = raw;
    if (body.startsWith('/me ')) { kind = 'action'; text = body.slice(4); }
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length && await sendCurrent(kind, text, channel)) {
      for (const line of lines) {
        const optimistic = { id: 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), ts: Date.now(), channel, text: line, kind };
        pending.push(optimistic);
        renderPending(optimistic);
      }
    }
  } finally {
    sendBusy = false; updateSendState();
  }
});

// -------------------------------------------------------- file upload ---
// pick (📎), drop, or paste stages an image, audio, video, text or
// json file on the composer with a preview — nothing sends until send
// is hit. then, per file: GET /api/bouncer/upload-token -> POST the
// file to the up-service as multipart {file, token, describe?} -> on
// success uploadFile returns the message text ("<url> —
// <description>" for images when the describe toggle is on, just the
// url otherwise; descriptions are opt-in, off by default — the
// up-service only describes when describe=1, and never for audio,
// video, text or json). the caller sends it, so the text and the
// files land together instead of the text racing ahead of a
// still-describing image. the sent url linkifies via the irc parser, same
// as any pasted link. onPhase reports the phase for the log row
// ("describing" once the describe starts). on any failure the status
// line says so in plain text, uploadFile returns null, and the file
// stays staged, so send can be hit again to retry it. the send api
// and the daemon are untouched. the up-service lives at
// up.casuconsulto.click (no port — caddy holds 443 since dec 9); the
// status line doubles as the upload progress line while an upload is
// running.

function setUploadStatus(text) {
  pushStatus.hidden = false;
  pushStatus.textContent = text;
}

// a status message that reverts on its own: the push status line is
// shared with upload/paste messages, and a paste diagnostic shouldn't
// sit there forever in place of "push: on — this device". after a few
// seconds the push status comes back — unless an upload is running,
// in which case refreshPushUi skips and the upload's own completion
// restores it instead.
let statusTimer = null;
function setTransientStatus(text, ms = 8000) {
  setUploadStatus(text);
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { statusTimer = null; refreshPushUi(); }, ms);
}

async function uploadFile(file, onPhase) {
  if (!current) { setUploadStatus('upload: pick a channel first.'); return null; }
  const isImage = file && file.type && file.type.startsWith('image/');
  if (!isImage && !isUploadable(file)) {
    setUploadStatus('upload: only images, audio, video, text and json — jpeg, png, webp, gif, heic, mp3, wav, ogg, m4a, mp4, webm, mov, txt, json.');
    return null;
  }
  if (uploadBusy) return null;
  uploadBusy = true;
  try {
    setUploadStatus('uploading…');
    const { res, data } = await api('/upload-token');
    if (res.status === 401) { showLogin(); return null; }
    if (!res.ok || !data || !data.ok || !data.token || !data.uploadUrl) {
      throw new Error((data && data.error) || ('token failed: ' + res.status));
    }
    const form = new FormData();
    form.append('file', file);
    form.append('token', data.token);
    // descriptions are opt-in (off by default): only ask for one when
    // the toggle is on and this file is an image. audio, video, text
    // and json never get described, so no describing state for them —
    // the upload goes straight to the return below.
    const wantDescribe = isImage && describeImages;
    if (wantDescribe) form.append('describe', '1');
    // preserve filename (oz, dec 13, 2026): opt-in, off by default.
    // on, the up-service keeps the (sanitized) original name in the
    // sidecar, the content-disposition, and the returned url's last
    // path segment — track names survive the trip. off, the form is
    // exactly what it always was.
    if (preserveFilename) form.append('preserve_name', '1');
    if (wantDescribe) { setUploadStatus('describing…'); if (onPhase) onPhase('describing'); }
    const upRes = await fetch(data.uploadUrl, { method: 'POST', body: form });
    let upData = null;
    try { upData = await upRes.json(); } catch { /* non-json body */ }
    if (!upRes.ok || !upData || !upData.ok || !upData.url) {
      const detail = upData && (upData.detail || upData.error);
      throw new Error(detail || ('upload failed: ' + upRes.status));
    }
    const text = (wantDescribe && upData.description) ? upData.url + ' — ' + upData.description : upData.url;
    // the status line goes back to push only once the upload is no
    // longer busy — refreshPushUi skips while uploadBusy is set.
    uploadBusy = false;
    await refreshPushUi();
    return text;
  } catch (e) {
    setUploadStatus('upload failed: ' + (e && e.message ? e.message : 'unknown error'));
    return null;
  } finally {
    uploadBusy = false;
  }
}

// staged attachments: pick / drop / paste stages files on the
// composer with a preview (messenger-style) and nothing leaves the
// device until send is hit — that way the wrong file never goes out
// by accident. × drops one before sending; switching channel or
// logging out drops them all.
function isUploadable(file) {
  if (!file) return false;
  const t = (file.type || '').toLowerCase();
  const name = file.name || '';
  // positively media, whatever the spelling — mime type, uti
  // (public.mpeg-4-audio), or the extension when the browser says
  // nothing useful.
  if (t.startsWith('image/') || t.startsWith('audio/') || t.startsWith('video/')) return true;
  if (t.includes('image') || t.includes('audio') || t.includes('video')) return true;
  if (t === 'text/plain' || t === 'application/json') return true;
  if (/\.(txt|json|mp3|wav|m4a|ogg|flac|opus|caf|aac|aiff|amr|wma|mp4|webm|mov|mkv)$/i.test(name)) return true;
  // no type at all: the browser can't say, so the up-service decides —
  // it sniffs content and 415s what it doesn't take, with the error
  // shown at send time. this was the dec 9 m4a failure: ios reports
  // no type for audio, and the old gate dropped the clip silently —
  // no server log, no error, nothing staged. a silent drop is worse
  // than a visible server rejection, so when in doubt, stage it.
  if (!t) return true;
  // a type the browser DOES report that isn't media or text is a real
  // no (pdf, zip, office docs...).
  return false;
}

function isVideoFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('video/')) return true;
  return !file.type && /\.(mp4|webm|mov|mkv)$/i.test(file.name || '');
}

function isAudioFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('audio/')) return true;
  if ((file.type || '').toLowerCase().includes('audio')) return true;
  return !file.type && /\.(mp3|wav|m4a|ogg|flac|opus|caf|aac|aiff|amr|wma)$/i.test(file.name || '');
}

// a rough waveform for staged audio: decode the file in an offline
// context and draw the peaks on a small canvas. preview only — the
// upload still sends the original file, and a file the browser can't
// decode (amr, wma) or that's too big to decode safely on a phone
// just keeps the ♪ chip. decode runs at stage time so the waveform
// is there by the time he looks; a failure is silent by design.
const WAVE_MAX_BYTES = 10 * 1024 * 1024;
const WAVE_PEAKS = 48;

async function computePeaks(file) {
  const ctx = new OfflineAudioContext(1, 1, 44100);
  const buf = await file.arrayBuffer();
  const audio = await ctx.decodeAudioData(buf);
  const data = audio.getChannelData(0);
  const peaks = [];
  const step = Math.max(1, Math.floor(data.length / WAVE_PEAKS));
  for (let i = 0; i < WAVE_PEAKS; i++) {
    let max = 0;
    const start = i * step;
    const end = Math.min(start + step, data.length);
    for (let j = start; j < end; j += Math.max(1, Math.floor(step / 32))) {
      const v = Math.abs(data[j]);
      if (v > max) max = v;
    }
    peaks.push(max);
  }
  return peaks;
}

function drawWave(canvas, peaks) {
  const dpr = window.devicePixelRatio || 1;
  const w = 160, h = 48;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const color = getComputedStyle(document.documentElement).getPropertyValue('--green').trim() || '#39ff6a';
  ctx.fillStyle = color;
  const bw = w / peaks.length;
  for (let i = 0; i < peaks.length; i++) {
    const bh = Math.max(2, peaks[i] * h);
    ctx.fillRect(i * bw + bw * 0.2, (h - bh) / 2, bw * 0.6, bh);
  }
}

function attachFiles(files) {
  let rejected = false;
  for (const file of files || []) {
    if (!isUploadable(file)) { rejected = true; continue; }
    const url = (file.type.startsWith('image/') || isVideoFile(file)) ? URL.createObjectURL(file) : null;
    const entry = { file, url, peaks: null };
    pendingFiles.push(entry);
    // audio gets a waveform if the browser can decode it in reasonable
    // memory — the entry is already staged, the peaks land when the
    // decode finishes and the preview re-renders.
    if (isAudioFile(file) && file.size <= WAVE_MAX_BYTES) {
      computePeaks(file).then((peaks) => {
        entry.peaks = peaks;
        renderPreview();
      }).catch(() => { /* keeps the ♪ chip */ });
    }
  }
  if (rejected) setUploadStatus('upload: only images, audio, video, text and json — jpeg, png, webp, gif, heic, mp3, wav, ogg, m4a, wma, mp4, webm, mov, txt, json.');
  renderPreview();
  msgInput.focus();
}

function removePending(entry) {
  const i = pendingFiles.indexOf(entry);
  if (i === -1) return;
  if (entry.url) URL.revokeObjectURL(entry.url);
  pendingFiles.splice(i, 1);
  renderPreview();
}

function clearPending() {
  for (const entry of pendingFiles) if (entry.url) URL.revokeObjectURL(entry.url);
  pendingFiles = [];
  renderPreview();
}

function renderPreview() {
  attachPreview.innerHTML = '';
  attachPreview.hidden = pendingFiles.length === 0;
  for (const entry of pendingFiles) {
    const item = document.createElement('div');
    item.className = 'preview-item';
    if (entry.url && isVideoFile(entry.file)) {
      const vid = document.createElement('video');
      vid.src = entry.url;
      vid.className = 'preview-video';
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'metadata';
      item.appendChild(vid);
    } else if (entry.url) {
      const img = document.createElement('img');
      img.src = entry.url;
      img.alt = entry.file.name || 'image to send';
      item.appendChild(img);
    } else {
      const chip = document.createElement('span');
      chip.className = 'preview-file';
      const isAudio = isAudioFile(entry.file);
      chip.textContent = (isAudio ? '♪ ' : '') + (entry.file.name || (isAudio ? 'audio file' : 'text file'));
      // audio with decoded peaks gets a rough waveform above the
      // filename chip; without peaks (still decoding, undecodable
      // format, or over the decode cap) it's just the chip.
      if (isAudio && entry.peaks) {
        item.className = 'preview-item preview-item-audio';
        const wave = document.createElement('canvas');
        wave.className = 'preview-wave';
        item.appendChild(wave);
        drawWave(wave, entry.peaks);
      }
      item.appendChild(chip);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'preview-remove';
    x.setAttribute('aria-label', 'remove attachment');
    x.textContent = '×';
    x.addEventListener('click', () => removePending(entry));
    item.appendChild(x);
    attachPreview.appendChild(item);
  }
  updateSendState();
  // descriptions are opt-in and off by default: when an image is
  // staged, offer the toggle here — nowhere else, so the composer
  // stays clean. the choice persists in localStorage.
  if (pendingFiles.some((e) => e.file.type && e.file.type.startsWith('image/'))) {
    const label = document.createElement('label');
    label.className = 'describe-toggle';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = describeImages;
    box.addEventListener('change', () => {
      describeImages = box.checked;
      try { localStorage.setItem('describeImages.v2', describeImages ? '1' : '0'); } catch { /* no storage */ }
    });
    label.append(box, document.createTextNode(' describe images'));
    attachPreview.appendChild(label);
  }
  // preserve filename: offered whenever anything is staged, any
  // type — audio is the motivating case, the rest work the same.
  if (pendingFiles.length) {
    const label = document.createElement('label');
    label.className = 'describe-toggle preserve-toggle';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = preserveFilename;
    box.addEventListener('change', () => {
      preserveFilename = box.checked;
      try { localStorage.setItem('preserveFilename.v1', preserveFilename ? '1' : '0'); } catch { /* no storage */ }
    });
    label.append(box, document.createTextNode(' preserve filename'));
    attachPreview.appendChild(label);
  }
}

// an upload in progress gets its own dimmed system row in the log —
// "uploading img_4829.jpg…" — then "describing…" while the up-service
// describes it. the row stays, like a command echo: the actual file
// message arrives below it as its own entry. that way a send with an
// image shows two entries, the progress and the thing itself, instead
// of the text going out alone while the image is still describing.
function renderUploadRow(file) {
  const row = document.createElement('div');
  row.className = 'msg sys';
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = fmtTime(Date.now());
  const body = document.createElement('span');
  body.className = 'body';
  body.textContent = 'uploading ' + (file.name || 'file') + '…';
  row.append(ts, body);
  logEl.appendChild(row);
  emptyState.hidden = true;
  logEl.scrollTop = logEl.scrollHeight;
  return body;
}

// several staged files go up one at a time, in order. returns the
// files that uploaded — {entry, text, body} each, in order — so the
// caller can send their messages before the text. uploadFile's
// uploadBusy guard only blocks a second upload started while one is
// in flight; these awaits are sequential, so each starts after the
// last finished. the composer cleans out the moment send is hit:
// staged files leave the input area here, and only come back if their
// upload or send fails — hit send again to retry, or × to drop. (not
// clearPending: that revokes the preview urls, and a failed file
// coming back needs its url alive.)
async function uploadPendingFiles() {
  if (!pendingFiles.length || !current) return [];
  const staged = [...pendingFiles];
  pendingFiles = [];
  renderPreview();
  const items = [];
  for (const entry of staged) {
    const body = renderUploadRow(entry.file);
    const text = await uploadFile(entry.file, (phase) => {
      if (phase === 'describing') body.textContent = 'describing ' + (entry.file.name || 'file') + '…';
    });
    if (text) items.push({ entry, text, body });
    else {
      body.textContent = 'upload failed: ' + (entry.file.name || 'file');
      pendingFiles.push(entry);
    }
  }
  renderPreview();
  return items;
}

// one /send per uploaded file, in order, with the same optimistic row
// the text path uses — the daemon echo replaces it by channel + text,
// as usual. a file that fails to send comes back into the input area,
// so send can be hit again to retry it; a file that sent has its
// preview url freed, the preview is already gone.
async function sendFileTexts(items, channel) {
  for (let i = 0; i < items.length; i++) {
    const { entry, text, body } = items[i];
    if (!(await sendCurrent('message', text, channel))) {
      if (!authed) {
        for (let j = i; j < items.length; j++) pendingFiles.push(items[j].entry);
        renderPreview();
        return;
      }
      body.textContent = 'send failed: ' + (entry.file.name || 'file');
      pendingFiles.push(entry);
      continue;
    }
    if (entry.url) URL.revokeObjectURL(entry.url);
    const optimistic = { id: 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), ts: Date.now(), channel, text, kind: 'message' };
    pending.push(optimistic);
    renderPending(optimistic);
  }
  renderPreview();
}

attachBtn.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', () => {
  const files = fileInput.files ? [...fileInput.files] : [];
  fileInput.value = '';
  if (files.length) attachFiles(files);
});

// drag and drop onto the log / composer, not just the picker: the
// drop target is the whole chat panel, so it works at phone width too
// (a phone files app can drag an image onto the page). the highlight
// is the only visual change; dropping anywhere else on the page does
// nothing, so a stray drop never navigates away.
chatPanel.addEventListener('dragenter', (e) => {
  e.preventDefault();
  chatPanel.classList.add('dragover');
});
chatPanel.addEventListener('dragover', (e) => {
  e.preventDefault();
  chatPanel.classList.add('dragover');
});
chatPanel.addEventListener('dragleave', (e) => {
  if (e.target === chatPanel || !chatPanel.contains(e.relatedTarget)) chatPanel.classList.remove('dragover');
});
chatPanel.addEventListener('drop', (e) => {
  e.preventDefault();
  chatPanel.classList.remove('dragover');
  const files = e.dataTransfer && e.dataTransfer.files ? [...e.dataTransfer.files] : [];
  if (files.length) attachFiles(files);
});

// paste: ctrl+v on desktop, paste from the clipboard on mobile —
// same event path either way (mobile browsers fire paste on the
// focused editable, i.e. the composer). read the clipboard items,
// take image, audio and video files, stage them on the composer,
// same as attach/drop — nothing sends until send is hit. a clipboard
// with no file in it is a plain text paste: do nothing and never
// preventDefault, so text still lands in the composer untouched. the
// listener is document-wide but only fires when the paste target is
// inside the chat panel, or the page body itself (clicking the log
// leaves focus on the body) — a paste into the join box or the
// passcode field is never touched.
//
// ios is flaky about what a file paste actually delivers, so the
// handler reads BOTH clipboardData.items and clipboardData.files
// (some versions populate files while items comes back empty), and a
// paste that clearly held a file but yielded nothing usable says so
// in the status line instead of silently doing nothing — that was the
// dec 9 m4a failure: paste an m4a, nothing stages, no error, no log.
// a file that arrives as a file:// link (a string, not the file) gets
// the same treatment: the page can't read a file:// url, so it says
// to use 📎 instead of pasting the useless link into the box.
document.addEventListener('paste', async (e) => {
  if (!authed || !current) return;
  const t = e.target;
  const inChat = t && (chatPanel.contains(t) || t === document.body || t === document.documentElement);
  if (!inChat) return;
  const cd = e.clipboardData;
  const items = (cd && cd.items) || [];
  let dtFiles = [];
  try { dtFiles = (cd && cd.files) || []; } catch { /* no files list */ }
  const files = [];
  const seen = new Set();
  let rejected = false;
  let nullFile = false;
  let fileUrl = false;
  let hasText = false;
  const addFile = (f) => {
    if (!f) return;
    if (!isUploadable(f)) { rejected = true; return; }
    const key = (f.name || '') + '|' + f.size + '|' + f.type;
    if (seen.has(key)) return;
    seen.add(key);
    files.push(f);
  };
  for (const item of items) {
    if (item.kind === 'file') {
      // getAsFile can throw on some browsers for some items — a throw
      // used to kill the whole handler silently, nothing staged, no
      // message. never let one item take the paste down with it.
      let f = null;
      try { f = item.getAsFile(); } catch { nullFile = true; }
      if (f) addFile(f);
      else nullFile = true;
    } else if (item.kind === 'string') {
      if ((item.type || '').includes('text')) hasText = true;
      if ((item.type || '').includes('file-url')) fileUrl = true;
    }
  }
  for (const f of dtFiles) addFile(f);
  if (files.length) {
    e.preventDefault();
    attachFiles(files);
    return;
  }
  // paste diagnostics are transient: they borrow the push status line
  // for a few seconds, then the push status comes back on its own.
  if (fileUrl) {
    e.preventDefault();
    setTransientStatus('paste: that came through as a file link, not the file — use 📎 to pick it instead.');
    return;
  }
  if (rejected) {
    setTransientStatus('upload: only images, audio, video, text and json — jpeg, png, webp, gif, heic, mp3, wav, ogg, m4a, wma, mp4, webm, mov, txt, json.');
    return;
  }
  // a clipboard that held only file-ish things and yielded nothing is
  // a failure worth naming; a plain text paste never reaches here.
  // and if the event fired but the clipboard came back completely
  // empty to the page, say that too — it means ios never handed the
  // file over at all, which is a different failure from a bad file.
  if (cd && !items.length && !dtFiles.length) {
    setTransientStatus('paste: nothing came through — the clipboard looks empty to the page. ios isn\'t handing the file over — use 📎 to pick it instead.');
  } else if ((nullFile || items.length) && !hasText) {
    setTransientStatus('paste: the file didn\'t come through — try 📎 instead.');
  }
});

usersToggle.addEventListener('click', () => {
  const collapsed = usersPanel.classList.toggle('collapsed');
  usersToggle.setAttribute('aria-expanded', String(!collapsed));
});

// ------------------------------------------------------- context menu ---
// right-click a conversation in the left bar: part a channel, close a
// privmsg, or copy the name. right-click a message: mention or
// message its author, copy the text. on mobile the same menus open
// on long-press (oz, dec 13, 2026) — one shared element, built fresh
// on every open from the row under the cursor/finger, using the same
// part/close/mention functions everything else uses so they can
// never drift apart. closes on a click anywhere else, on escape, or
// on a right-click elsewhere.

function closeCtxMenu() {
  ctxMenu.hidden = true;
  ctxMenu.innerHTML = '';
}

function ctxMenuItem(label, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', () => { closeCtxMenu(); onClick(); });
  return b;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // the clipboard api needs a secure context + permission; the
    // textarea fallback works everywhere.
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* nothing left to try */ }
    ta.remove();
  }
}

// show the built menu at (x, y), pulled back inside the viewport
// when the cursor/finger is near the right or bottom edge — at
// phone width a press in the corner must not push it off screen.
function placeCtxMenu(x, y) {
  ctxMenu.hidden = false;
  const w = ctxMenu.offsetWidth, h = ctxMenu.offsetHeight;
  ctxMenu.style.left = Math.max(0, Math.min(x, window.innerWidth - w - 4)) + 'px';
  ctxMenu.style.top = Math.max(0, Math.min(y, window.innerHeight - h - 4)) + 'px';
}

function openCtxMenu(x, y, conv) {
  const dm = isDm(conv);
  ctxMenu.innerHTML = '';
  ctxMenu.appendChild(ctxMenuItem(dm ? 'close conversation' : 'part ' + conv, () => {
    if (dm) closeConversation(conv); else partChannel(conv);
  }));
  ctxMenu.appendChild(ctxMenuItem('copy name', () => copyText(conv)));
  placeCtxMenu(x, y);
}

function openMsgCtxMenu(x, y, row) {
  const nick = row.dataset.nick;
  ctxMenu.innerHTML = '';
  // mention is channel-only (setMention guards it too); a dm with
  // the author is one tap away instead of typing /msg by hand.
  if (nick && current && !isDm(current)) {
    ctxMenu.appendChild(ctxMenuItem('mention ' + nick, () => setMention(nick)));
  }
  if (nick) {
    ctxMenu.appendChild(ctxMenuItem('message ' + nick, () => openDm(nick)));
  }
  const body = row.querySelector('.body');
  ctxMenu.appendChild(ctxMenuItem('copy message',
    () => copyText(body ? body.textContent : row.textContent.trim())));
  placeCtxMenu(x, y);
}

channelList.addEventListener('contextmenu', (e) => {
  const li = e.target.closest('li');
  const conv = li && li.dataset.conv;
  if (!conv) return;
  e.preventDefault();
  e.stopPropagation();
  // android fires contextmenu from the same long-press our timer
  // already handled; don't rebuild the menu under the finger.
  if (Date.now() - longPressFiredAt < 800) return;
  openCtxMenu(e.clientX, e.clientY, conv);
});

// only a row with a real author gets the message menu. topic and
// other system lines, command echoes, upload rows, and own rows
// carry no data-nick, so right-click/long-press on them opens
// nothing of ours — the browser's native menu is left alone there,
// same as anywhere else outside a menu surface.
function msgMenuRow(target) {
  if (!target.closest) return null;
  const row = target.closest('.msg');
  return row && row.dataset.nick ? row : null;
}

logEl.addEventListener('contextmenu', (e) => {
  const row = msgMenuRow(e.target);
  if (!row) return;
  e.preventDefault();
  e.stopPropagation();
  if (Date.now() - longPressFiredAt < 800) return;
  openMsgCtxMenu(e.clientX, e.clientY, row);
});

// --------------------------------------------------------- long-press ---
// touch/pen hold ~500ms on a conversation or message row opens the
// context menu at the finger. moving beyond a small threshold (a
// scroll starting) or lifting early cancels. while the press is
// armed the row suppresses native text selection / ios callout so
// the two don't fight; the click that trails the finger lifting is
// swallowed so it can't dismiss the menu, mention the author, or
// follow a link under the finger. mouse is gated out — right-click
// is the desktop path.
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;
let longPressTimer = null;
let longPressStart = null; // {x, y, el, open}
let longPressFiredAt = 0;
let suppressClickUntil = 0;

function cancelLongPress() {
  if (longPressTimer) clearTimeout(longPressTimer);
  longPressTimer = null;
  if (longPressStart) longPressStart.el.classList.remove('lp-arm');
  longPressStart = null;
}

function longPressTarget(e) {
  if (!e.target.closest) return null;
  if (channelList.contains(e.target)) {
    const li = e.target.closest('li');
    if (li && li.dataset.conv) {
      const conv = li.dataset.conv;
      return { el: li, open: (x, y) => openCtxMenu(x, y, conv) };
    }
    return null;
  }
  if (logEl.contains(e.target)) {
    const row = msgMenuRow(e.target);
    if (row) return { el: row, open: (x, y) => openMsgCtxMenu(x, y, row) };
  }
  return null;
}

function onLongPressDown(e) {
  if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
  const target = longPressTarget(e);
  if (!target) return;
  cancelLongPress();
  longPressStart = { x: e.clientX, y: e.clientY, ...target };
  target.el.classList.add('lp-arm');
  longPressTimer = setTimeout(() => {
    longPressTimer = null;
    longPressFiredAt = Date.now();
    suppressClickUntil = Date.now() + 700;
    try { if (navigator.vibrate) navigator.vibrate(10); } catch { /* no haptics */ }
    longPressStart.open(longPressStart.x, longPressStart.y);
  }, LONG_PRESS_MS);
}

function onLongPressMove(e) {
  if (!longPressStart) return;
  const dx = e.clientX - longPressStart.x;
  const dy = e.clientY - longPressStart.y;
  if (dx * dx + dy * dy > LONG_PRESS_MOVE_PX * LONG_PRESS_MOVE_PX) {
    cancelLongPress();
  }
}

for (const surface of [channelList, logEl]) {
  surface.addEventListener('pointerdown', onLongPressDown);
  surface.addEventListener('pointermove', onLongPressMove);
  surface.addEventListener('pointerup', () => {
    // the trailing click lands immediately after lift; once the
    // finger is up, only that click needs swallowing — a deliberate
    // outside tap a beat later should dismiss normally.
    if (suppressClickUntil) {
      suppressClickUntil = Math.min(suppressClickUntil, Date.now() + 350);
    }
    cancelLongPress();
  });
  surface.addEventListener('pointercancel', cancelLongPress);
  // a scroll that starts without a move we saw still cancels
  surface.addEventListener('scroll', () => {
    if (longPressTimer) cancelLongPress();
  }, { passive: true });
}

// swallow the click trailing a fired long-press (capture, before
// the dismiss/mention/link handlers see it). menu items themselves
// stay clickable.
document.addEventListener('click', (e) => {
  if (Date.now() < suppressClickUntil && !ctxMenu.contains(e.target)) {
    e.preventDefault();
    e.stopPropagation();
    suppressClickUntil = 0;
  }
}, true);

document.addEventListener('click', (e) => {
  if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) closeCtxMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeCtxMenu();
});
document.addEventListener('contextmenu', (e) => {
  if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) closeCtxMenu();
});

joinForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const raw = joinInput.value.trim().replace(/^\/join\s+/, '');
  joinInput.value = '';
  if (!raw || !current) return;
  const target = raw.startsWith('#') || raw.startsWith('&') ? raw : '#' + raw;
  if (await sendCurrent('join', '', target)) switchChannel(target);
});

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginError.hidden = true;
  const { res, data } = await api('/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: passcodeInput.value }),
  });
  passcodeInput.value = '';
  if (res.ok && data && data.ok) {
    current = null;
    bootstrap();
  } else {
    loginError.hidden = false;
    passcodeInput.focus();
  }
});

logoutBtn.addEventListener('click', async () => {
  await api('/auth', { method: 'DELETE' });
  showLogin();
});

// ---------------------------------------------------------- passkey --
// webauthn login alongside the passcode (oz, dec 17, 2026: passkey
// everywhere a passcode is required, passcode stays fallback).
// one design for irc (dec 18 audit): ceremony + credential registry
// live in bownser only (api.casuconsulto.click/bownser/auth/passkey/*,
// rp_id hardchats.casuconsulto.click — the narrowest binding; the
// preview host cannot run ceremonies, passcode is the fallback
// there). this client talks to bownser directly (its cors allowlist
// covers this origin); after a login assertion bownser mints the
// same session-token family this api signs, and /passkey/session
// adopts it as the ui cookie. enroll/status are gated by a live
// session bearer, fetched fresh from /bownser-token (ui-authed).
// every failure here leaves the passcode path untouched.
const passkeyLoginBtn = $('passkeyLoginBtn');
const passkeyEnrollBtn = $('passkeyEnrollBtn');
const passkeyStatus = $('passkeyStatus');
function b64urlToBuf(s) {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
  const bin = atob(b64 + pad);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}
function bufToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function passkeySupported() {
  return Boolean(window.PublicKeyCredential && navigator.credentials);
}
async function bwPasskey(path, opts) {
  const res = await fetch(bwApiBase + path, Object.assign({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }, opts || {}));
  let data = null;
  try { data = await res.json(); } catch { /* non-json body */ }
  return { res, data };
}
async function freshBwToken() {
  const { res, data } = await api('/bownser-token');
  if (!res.ok || !data || !data.token) throw new Error('no session token');
  if (data.apiBase) bwApiBase = data.apiBase;
  return data.token;
}
async function refreshPasskeyUi() {
  if (!passkeySupported()) {
    if (passkeyStatus) passkeyStatus.textContent = 'passkey: not supported in this browser';
    if (passkeyEnrollBtn) passkeyEnrollBtn.disabled = true;
    return;
  }
  // login button shows only when a credential exists server-side;
  // bownser options is unauthenticated and lists allow_credentials
  // (empty = nobody enrolled yet).
  try {
    const { data } = await bwPasskey('/auth/passkey/options');
    const enrolled = Boolean(data && data.ok &&
      Array.isArray(data.allow_credentials) && data.allow_credentials.length);
    if (passkeyLoginBtn) passkeyLoginBtn.hidden = !enrolled;
    if (data && data.rp_id && location.hostname !== data.rp_id &&
        passkeyStatus && !authed) {
      passkeyStatus.textContent = 'passkey: prod host only (passcode here)';
    }
  } catch { if (passkeyLoginBtn) passkeyLoginBtn.hidden = true; }
  if (authed && passkeyStatus) {
    try {
      const token = await freshBwToken();
      const { data } = await bwPasskey('/auth/passkey/status', {
        method: 'GET', body: undefined,
        headers: { Authorization: 'Bearer ' + token },
      });
      passkeyStatus.textContent = data && data.ok
        ? 'passkey: ' + data.count + ' enrolled'
        : 'passkey: status unavailable';
    } catch { passkeyStatus.textContent = 'passkey: status unavailable'; }
  }
}
if (passkeyLoginBtn) passkeyLoginBtn.addEventListener('click', async () => {
  loginError.hidden = true;
  passkeyLoginBtn.disabled = true;
  try {
    const { data } = await bwPasskey('/auth/passkey/options');
    if (!data || !data.ok || !data.allow_credentials.length) {
      throw new Error('no passkey enrolled');
    }
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: b64urlToBuf(data.challenge),
        rpId: data.rp_id,
        allowCredentials: data.allow_credentials.map((c) => ({
          type: 'public-key', id: b64urlToBuf(c.id),
        })),
        timeout: data.timeout,
        userVerification: data.user_verification || 'required',
      },
    });
    if (!cred) throw new Error('no credential returned');
    const { res, data: out } = await bwPasskey('/auth/passkey', {
      body: JSON.stringify({
        credential_id: bufToB64url(cred.rawId),
        client_data_json: bufToB64url(cred.response.clientDataJSON),
        authenticator_data: bufToB64url(cred.response.authenticatorData),
        signature: bufToB64url(cred.response.signature),
      }),
    });
    if (!res.ok || !out || !out.ok || !out.token) {
      throw new Error('passkey login refused');
    }
    // adopt the bownser session as the ui cookie, then boot as usual
    const adopted = await api('/passkey/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: out.token }),
    });
    if (!adopted.res.ok || !adopted.data || !adopted.data.ok) {
      throw new Error('session adoption refused');
    }
    current = null;
    bootstrap();
  } catch {
    loginError.textContent = 'passkey login failed — passcode still works.';
    loginError.hidden = false;
  } finally {
    passkeyLoginBtn.disabled = false;
  }
});
if (passkeyEnrollBtn) passkeyEnrollBtn.addEventListener('click', async () => {
  passkeyEnrollBtn.disabled = true;
  try {
    const token = await freshBwToken();
    const auth = { Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json' };
    const { res, data } = await bwPasskey('/auth/passkey/enroll/options',
      { headers: auth });
    if (!res.ok || !data || !data.ok) throw new Error('options refused');
    if (passkeyStatus) passkeyStatus.textContent = 'passkey: approve on your device…';
    const sel = data.authenticator_selection || {};
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: b64urlToBuf(data.challenge),
        rp: data.rp,
        user: {
          id: b64urlToBuf(data.user.id),
          name: data.user.name,
          displayName: data.user.display_name,
        },
        pubKeyCredParams: data.pub_key_cred_params,
        timeout: data.timeout,
        attestation: data.attestation || 'none',
        excludeCredentials: (data.exclude_credentials || []).map((c) => ({
          type: 'public-key', id: b64urlToBuf(c.id),
        })),
        authenticatorSelection: {
          residentKey: sel.resident_key || 'preferred',
          userVerification: sel.user_verification || 'required',
        },
      },
    });
    if (!cred) throw new Error('no credential returned');
    const { res: res2, data: out } = await bwPasskey('/auth/passkey/enroll', {
      headers: auth,
      body: JSON.stringify({
        credential_id: bufToB64url(cred.rawId),
        attestation_object: bufToB64url(cred.response.attestationObject),
        client_data_json: bufToB64url(cred.response.clientDataJSON),
      }),
    });
    if (!res2.ok || !out || !out.ok) throw new Error('enroll refused');
    if (passkeyStatus) passkeyStatus.textContent = 'passkey: enrolled';
    refreshPasskeyUi();
  } catch {
    if (passkeyStatus) passkeyStatus.textContent = 'passkey: enrollment failed — passcode unchanged';
  } finally {
    passkeyEnrollBtn.disabled = false;
  }
});

// settings panel (⚙ in the header): holds the shared theme selector
// (mounted by appearance.js). toggles open/closed, closes on a click
// elsewhere or escape. clicks inside the panel (selector preview /
// apply / cancel) don't close it. the inside test uses composedPath,
// not contains(e.target): the selector re-renders on a theme-card
// click, detaching the clicked node before the event bubbles here,
// so contains() reads it as an outside click and the panel slammed
// shut on every preview (caught in the dec 11 browser check).
// composedPath is the path the event actually travelled, detached
// nodes included.
const settingsBtn = document.getElementById('settingsBtn');
const settingsPanel = document.getElementById('settingsPanel');
if (settingsBtn && settingsPanel) {
  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    settingsPanel.hidden = !settingsPanel.hidden;
  });
  document.addEventListener('click', (e) => {
    const path = e.composedPath ? e.composedPath() : [e.target];
    if (!settingsPanel.hidden && !path.includes(settingsPanel) && e.target !== settingsBtn) settingsPanel.hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !settingsPanel.hidden) settingsPanel.hidden = true;
  });
}

// a full page reload, for the home-screen web app, which has no
// browser chrome and therefore no refresh button of its own. a real
// reload, not a re-poll: it restarts the poll loop and re-fetches
// everything, which is the point when the page has gone stale.
refreshBtn.addEventListener('click', () => location.reload());

// ------------------------------------------------------------ web push ---
// web push (not the in-page Notification api — that one dies with the tab).
// the service worker lives at /sw.js, scope /; the
// server side is /api/bouncer/push/*, VAPID, subscriptions in the same kv.
// iphone: this only delivers in the background from the home-screen app
// (safari -> share -> add to home screen, ios 16.4+), never from a plain
// safari tab.

const pushSupported = ('serviceWorker' in navigator) && ('PushManager' in window);

let pushReg = null;
let pushInitDone = false;

if ('serviceWorker' in navigator) {
  // register on page load, login or not — the worker has to exist before
  // the app can subscribe, and registration is harmless unauthenticated.
  navigator.serviceWorker.register('/sw.js').catch(() => { /* push just stays off */ });
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function refreshPushUi() {
  if (uploadBusy) return; // the status line belongs to the upload right now
  if (!pushSupported) {
    pushBtn.hidden = true;
    pushStatus.hidden = false;
    pushStatus.textContent = 'push: not supported in this browser';
    return;
  }
  pushStatus.hidden = false;
  try {
    pushReg = pushReg || await navigator.serviceWorker.getRegistration('/');
    if (!pushReg) { pushBtn.hidden = true; pushStatus.textContent = 'push: reload once'; return; }
    const sub = await pushReg.pushManager.getSubscription();
    if (Notification.permission === 'denied') {
      pushBtn.hidden = false;
      pushBtn.disabled = true;
      pushBtn.textContent = 'notifications blocked';
      pushStatus.textContent = 'push: blocked';
      return;
    }
    pushBtn.disabled = false;
    if (sub) {
      pushBtn.hidden = false;
      pushBtn.textContent = 'notifications on ✓';
      pushStatus.textContent = 'push: on — this device';
    } else {
      pushBtn.hidden = false;
      pushBtn.textContent = 'enable notifications';
      pushStatus.textContent = 'push: off';
    }
  } catch {
    pushBtn.hidden = true;
    pushStatus.textContent = 'push: couldn’t check — reload';
  }
}

async function initPush() {
  if (pushInitDone) { refreshPushUi(); return; }
  pushInitDone = true;
  await refreshPushUi();
}

pushBtn.addEventListener('click', async () => {
  if (!pushSupported || pushBtn.disabled) return;
  pushBtn.disabled = true;
  try {
    pushReg = pushReg || await navigator.serviceWorker.getRegistration('/');
    if (!pushReg) throw new Error('no service worker registration');
    const existing = await pushReg.pushManager.getSubscription();
    if (existing) {
      // turn off: unsubscribe locally, then remove the server copy.
      const endpoint = existing.endpoint;
      await existing.unsubscribe();
      await api('/push/unsubscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint }),
      });
    } else {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { await refreshPushUi(); return; }
      const { res, data } = await api('/push/config');
      if (!res.ok || !data || !data.vapidPublicKey) throw new Error('push not configured on the server');
      const sub = await pushReg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(data.vapidPublicKey),
      });
      const saved = await api('/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sub.toJSON()),
      });
      if (!saved.res.ok) {
        await sub.unsubscribe();
        throw new Error('server rejected the subscription');
      }
    }
  } catch (e) {
    pushStatus.hidden = false;
    pushStatus.textContent = 'push: couldn’t change the subscription (' + (e && e.message ? e.message : 'unknown error') + ').';
  } finally {
    pushBtn.disabled = false;
    await refreshPushUi();
  }
});


document.addEventListener('visibilitychange', () => {
  // the service worker logs each received push to indexeddb; re-read it
  // when the tab comes back so the status line stays honest.
  if (!document.hidden && authed) refreshPushUi();
});

// ------------------------------------------- archive scrollback + search --
// the kv window holds the last 500 messages per conversation; older
// than that lives in the box archive service, reached only through
// /api/bouncer/archive (the proxy holds the bearer token — it never
// reaches this page). two ways in:
//
//   scrollback — the bar above the log (and scrolling near the top)
//     fetches history before the oldest rendered message and prepends
//     it, scroll position preserved, deduped against the kv window by
//     id and by (ts, nick, text). has_more=false ends at a quiet
//     "beginning of archive" line.
//   search — ⌕ in the header opens a panel; scope is this
//     conversation or all of them. tapping a result loads the archive
//     context around it (context mode: live poll appends held, the
//     bar offers back-to-live, which reloads the kv window).
//
// archive timestamps are unix seconds (float) per the service
// contract; everything here converts to ms at the boundary so the
// render path only ever sees the kv shape. when the archive env is
// unset the proxy 503s and both surfaces say "archive unavailable" —
// chat itself never depends on the archive.
//
// note on placement: this section sits at the bottom, but
// appendMessages/poll/switchChannel above call noteRendered /
// resetArchive / read archive.context. those are function
// declarations (hoisted) and the state lets below are initialized
// during the initial script run, before bootstrap() at the very
// bottom starts any polling — so by the time anything calls them,
// they exist.

function freshArchive() {
  return {
    loading: false,     // a history fetch is in flight
    error: false,       // last history fetch failed — bar offers retry
    unavailable: false, // proxy 503: archive not configured
    beginning: false,   // has_more came back false: nothing older
    context: false,     // viewing search context, live appends held
    cursorMs: null,     // oldest rendered/fetched ts — the before_ts
    autoArmed: true,    // near-top scroll may auto-load (see below)
  };
}
let archive = freshArchive();
let renderedKeys = new Set();

// dedupe key for the kv/archive seam: the same message can arrive
// from both with different ids, so identity is (ts, nick, text).
// system lines key on (type, nick, second) instead — their display
// text is synthesized (kv) vs however the archive stored it, and the
// two spellings shouldn't double-render a join.
function msgKey(m) {
  const nick = (m.nick || '').toLowerCase();
  if (SYS_TYPES.has(m.type)) return 'sys|' + m.type + '|' + nick + '|' + Math.round(m.ts / 1000);
  return Math.round(m.ts) + '|' + nick + '|' + (m.text || '');
}

function noteRendered(m) {
  renderedKeys.add(msgKey(m));
  if (archive.cursorMs === null || m.ts < archive.cursorMs) archive.cursorMs = m.ts;
}

function resetArchive() {
  archive = freshArchive();
  renderedKeys = new Set();
  renderArchiveBar();
}

// archive row -> the kv/render shape, through the same
// normalization as live daemon events: join/part/topic synthesize
// display text, names/names_end (state only, empty nick+text)
// drop instead of rendering as "unknown" rows (oz screenshot
// dec 16 2026). echo is your own sent message.
function archiveToMessage(a) {
  if (!a || typeof a !== 'object') return null;
  return normalizeDaemonEvent({
    id: a.id, ts: a.ts, type: a.type, channel: a.channel,
    nick: a.nick, text: a.text, target: a.target,
    echo: !!a.echo, prefix: a.prefix,
    art_lines: a.art_lines, burst_count: a.burst_count,
  });
}

function renderArchiveBar() {
  if (!archiveBar) return;
  archiveBar.innerHTML = '';
  let main;
  if (archive.loading) {
    main = document.createElement('span');
    main.className = 'archive-note';
    main.textContent = 'loading older…';
  } else if (archive.unavailable) {
    main = document.createElement('span');
    main.className = 'archive-note';
    main.textContent = 'archive unavailable';
  } else if (archive.beginning) {
    main = document.createElement('span');
    main.className = 'archive-note';
    main.textContent = 'beginning of archive';
  } else {
    main = document.createElement('button');
    main.type = 'button';
    main.className = 'archive-btn';
    main.textContent = archive.error
      ? "couldn't load older — tap to retry"
      : '↑ load older messages';
    main.addEventListener('click', () => loadOlder());
  }
  archiveBar.appendChild(main);
  if (archive.context) {
    const live = document.createElement('button');
    live.type = 'button';
    live.className = 'archive-live';
    live.textContent = 'back to live ↓';
    live.addEventListener('click', backToLive);
    archiveBar.appendChild(live);
  }
}

// scroll preservation for a prepend: everything already on screen
// shifts down by exactly the height that was added above it.
function prependScrollTop(oldTop, oldHeight, newHeight) {
  return oldTop + Math.max(0, newHeight - oldHeight);
}

function prependMessages(msgs) {
  if (!msgs.length) return 0;
  const oldHeight = logEl.scrollHeight;
  const oldTop = logEl.scrollTop;
  const frag = document.createDocumentFragment();
  for (const m of msgs) {
    seenIds.add(m.id);
    noteRendered(m);
    frag.appendChild(renderMessage(m));
  }
  logEl.insertBefore(frag, logEl.firstChild);
  logEl.scrollTop = prependScrollTop(oldTop, oldHeight, logEl.scrollHeight);
  emptyState.hidden = true;
  return msgs.length;
}

async function fetchArchive(params) {
  if (transport === 'ws') {
    // f23 granular reads replace the kv archive proxy; row shape
    // is the archive service's either way.
    if (params.mode === 'search') {
      const q = new URLSearchParams({ q: params.q, limit: params.limit || '50' });
      if (params.channel) q.set('conversation', convId(params.channel));
      if (params.before_ts) q.set('before_ts', params.before_ts);
      return bwFetch('/search?' + q.toString());
    }
    const q = new URLSearchParams({
      conversation: convId(params.channel), limit: params.limit || '100',
    });
    if (params.before_ts) q.set('before_ts', params.before_ts);
    return bwFetch('/history?' + q.toString());
  }
  const qs = new URLSearchParams(params).toString();
  return api('/archive?' + qs);
}

// one page older. a page that dedupes to nothing (the archive
// overlapping the kv window) advances the cursor and chains to the
// next page, capped, so one tap/scroll always lands new rows or the
// beginning — never a silent no-op that looks broken.
async function loadOlder(chain) {
  chain = chain || 0;
  if (!authed || !current || archive.loading || archive.beginning || archive.unavailable) return;
  const st = archive; // switchChannel swaps the object; stale replies check identity
  const conv = current;
  st.loading = true;
  st.error = false;
  renderArchiveBar();
  try {
    const params = { mode: 'history', channel: conv, limit: '100' };
    if (st.cursorMs !== null) params.before_ts = String(st.cursorMs / 1000);
    const { res, data } = await fetchArchive(params);
    if (st !== archive) return; // conversation changed mid-flight
    if (res.status === 401) { showLogin(); return; }
    if (res.status === 503) { st.unavailable = true; return; }
    if (!data || !data.ok || !Array.isArray(data.messages)) { st.error = true; return; }
    const msgs = data.messages.map(archiveToMessage).filter(Boolean).sort((a, b) => a.ts - b.ts);
    // cursor advances over raw fetched rows, dropped state-only
    // rows (names) included, so an all-names page can't wedge it
    const rawTs = data.messages.map((m) => Number(m.ts) * 1000).filter((t) => t > 0);
    if (rawTs.length && (st.cursorMs === null || Math.min(...rawTs) < st.cursorMs)) {
      st.cursorMs = Math.min(...rawTs);
    }
    const fresh = msgs.filter((m) => !seenIds.has(m.id) && !renderedKeys.has(msgKey(m)));
    prependMessages(fresh);
    if (data.has_more === false) st.beginning = true;
    st.loading = false;
    renderArchiveBar();
    if (!fresh.length && msgs.length && data.has_more && chain < 5) {
      return await loadOlder(chain + 1);
    }
  } catch {
    if (st === archive) st.error = true;
  } finally {
    if (st === archive) { st.loading = false; renderArchiveBar(); }
  }
}

// scrolling near the top loads older too — the button is the reliable
// phone affordance, this is the natural one. auto-load disarms after
// firing and re-arms once you've scrolled back down past 240px, so a
// short prepended page can't chain-fetch to the beginning of time.
logEl.addEventListener('scroll', () => {
  if (logEl.scrollTop > 240) archive.autoArmed = true;
  if (logEl.scrollTop < 120 && archive.autoArmed) {
    archive.autoArmed = false;
    loadOlder();
  }
});

function backToLive() {
  if (current) switchChannel(current); // full kv-window reload
}

// ---------------------------------------------------------- search ui --
let searchScope = 'current'; // 'current' | 'all'
let searchQuery = '';
let searchBeforeTs = null;   // oldest result ts (sec), for "more"
let searchHasMore = false;
let searchLoading = false;

function openSearchPanel() {
  if (!authed) return;
  const settings = document.getElementById('settingsPanel');
  if (settings) settings.hidden = true; // one popover at a time
  searchPanel.hidden = false;
  searchBtn.setAttribute('aria-expanded', 'true');
  searchInput.focus();
  searchInput.select();
}

function closeSearchPanel() {
  if (!searchPanel) return;
  searchPanel.hidden = true;
  if (searchBtn) searchBtn.setAttribute('aria-expanded', 'false');
}

function setSearchScope(scope) {
  searchScope = scope;
  scopeCurrent.setAttribute('aria-pressed', String(scope === 'current'));
  scopeAll.setAttribute('aria-pressed', String(scope === 'all'));
}

function setSearchStatus(text) {
  searchStatus.hidden = !text;
  searchStatus.textContent = text || '';
}

// snippet around the first match, rendered colored with the match
// marked. matching happens in visible coordinates (formatting
// stripped, color digits with it), so a query never matches — or
// leaks — the digits of a color code, and the window cuts the
// formatted segments at visible offsets. everything lands as
// spans/text nodes and a real <mark> element, never innerHTML, so
// message text can never inject markup into the results list.
function appendSnippet(parent, text, q) {
  const segments = parseIrc(text);
  const visible = segments.map((seg) => seg.text).join('');
  const needle = String(q || '').toLowerCase();
  const i = needle ? visible.toLowerCase().indexOf(needle) : -1;
  let start;
  let end;
  let markStart = -1;
  let markEnd = -1;
  if (i < 0) {
    start = 0;
    end = Math.min(visible.length, 180);
  } else {
    start = Math.max(0, i - 60);
    end = Math.min(visible.length, i + needle.length + 100);
    markStart = i;
    markEnd = i + needle.length;
  }
  if (start > 0) parent.appendChild(document.createTextNode('…'));
  let pos = 0;
  for (const seg of segments) {
    const segStart = pos;
    const segEnd = pos + seg.text.length;
    pos = segEnd;
    const from = Math.max(start, segStart);
    const to = Math.min(end, segEnd);
    if (from >= to) continue;
    // cut this segment's slice at the mark boundaries, so the
    // marked piece keeps its formatting inside the <mark>.
    const cuts = [from, to];
    if (markStart > from && markStart < to) cuts.push(markStart);
    if (markEnd > from && markEnd < to) cuts.push(markEnd);
    cuts.sort((a, b) => a - b);
    for (let k = 0; k + 1 < cuts.length; k++) {
      const piece = seg.text.slice(cuts[k] - segStart, cuts[k + 1] - segStart);
      if (!piece) continue;
      const node = ircSpan(seg, piece);
      if (markStart >= 0 && cuts[k] >= markStart && cuts[k] < markEnd) {
        const mark = document.createElement('mark');
        mark.appendChild(node);
        parent.appendChild(mark);
      } else {
        parent.appendChild(node);
      }
    }
  }
  if (end < visible.length) parent.appendChild(document.createTextNode('…'));
}

function renderSearchResult(r, q) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'search-result';
  const meta = document.createElement('span');
  meta.className = 'sr-meta';
  const chan = document.createElement('span');
  chan.className = 'sr-chan';
  chan.textContent = r.channel || '';
  const nick = document.createElement('span');
  nick.className = 'sr-nick';
  nick.textContent = r.nick || '';
  meta.append(chan, document.createTextNode(' · '), nick,
    document.createTextNode(' · ' + fmtMsgTime(Math.round(Number(r.ts) * 1000))));
  const body = document.createElement('span');
  body.className = 'sr-text';
  // colored snippet, match marked; an art summary found here taps
  // through to its context row, whose body links into the viewer.
  appendSnippet(body, r.text, q);
  row.append(meta, body);
  row.addEventListener('click', () => jumpToResult(r));
  return row;
}

async function runSearch(more) {
  if (searchLoading) return;
  const q = more ? searchQuery : searchInput.value.trim();
  if (!q) { setSearchStatus('type something to search for.'); return; }
  if (!more) {
    searchQuery = q;
    searchBeforeTs = null;
    searchResults.innerHTML = '';
    searchMore.hidden = true;
  }
  searchLoading = true;
  setSearchStatus('searching…');
  try {
    const params = { mode: 'search', q, limit: '50' };
    // f31: unscoped search is oz's archive; tacitus view searches
    // the viewed conversation only.
    if ((searchScope === 'current' || readOnlyView()) && current) params.channel = current;
    if (more && searchBeforeTs !== null) params.before_ts = String(searchBeforeTs);
    const { res, data } = await fetchArchive(params);
    if (res.status === 401) { showLogin(); return; }
    if (res.status === 503) { setSearchStatus('archive unavailable — search needs the archive service.'); return; }
    if (!data || !data.ok || !Array.isArray(data.results)) {
      setSearchStatus("search failed — try again.");
      return;
    }
    for (const r of data.results) searchResults.appendChild(renderSearchResult(r, q));
    if (data.results.length) {
      searchBeforeTs = Number(data.results[data.results.length - 1].ts);
    }
    searchHasMore = data.has_more === true;
    searchMore.hidden = !searchHasMore;
    const n = searchResults.children.length;
    setSearchStatus(n ? n + (n === 1 ? ' result' : ' results') + (searchHasMore ? ' — more below' : '') : 'no matches.');
  } catch {
    setSearchStatus("search failed — try again.");
  } finally {
    searchLoading = false;
  }
}

// tap a result: land on that message in its conversation, with the
// archive context around it. before_ts = result ts + 1s pulls the
// ~50 messages up to and just past it; the result itself is forced
// in if the page somehow missed it. context mode holds live poll
// appends until back-to-live.
async function jumpToResult(r) {
  const conv = r.channel;
  if (!conv) return;
  closeSearchPanel();
  if (conv !== current) switchChannel(conv);
  const st = archive;
  st.context = true;
  st.loading = true;
  st.error = false;
  renderArchiveBar();
  try {
    const { res, data } = await fetchArchive({
      mode: 'history', channel: conv, limit: '50',
      before_ts: String(Number(r.ts) + 1),
    });
    if (st !== archive) return;
    if (res.status === 401) { showLogin(); return; }
    if (res.status === 503) {
      st.context = false; st.unavailable = true; renderArchiveBar(); poll();
      return;
    }
    if (!data || !data.ok || !Array.isArray(data.messages)) throw new Error('archive');
    const msgs = data.messages.map(archiveToMessage).filter(Boolean).sort((a, b) => a.ts - b.ts);
    const target = archiveToMessage(r);
    if (!target) return;
    if (!msgs.some((m) => m.id === target.id || msgKey(m) === msgKey(target))) {
      msgs.push(target);
      msgs.sort((a, b) => a.ts - b.ts);
    }
    logEl.innerHTML = '';
    seenIds = new Set();
    renderedKeys = new Set();
    st.cursorMs = null;
    let targetRow = null;
    for (const m of msgs) {
      seenIds.add(m.id);
      noteRendered(m);
      const row = renderMessage(m);
      if (m.id === target.id || msgKey(m) === msgKey(target)) targetRow = row;
      logEl.appendChild(row);
    }
    emptyState.hidden = msgs.length > 0;
    st.beginning = data.has_more === false;
    st.loading = false;
    renderArchiveBar();
    if (targetRow) {
      targetRow.classList.add('context-target');
      if (targetRow.scrollIntoView) targetRow.scrollIntoView({ block: 'center' });
    }
  } catch {
    if (st !== archive) return;
    st.context = false;
    st.loading = false;
    st.error = true;
    renderArchiveBar();
    setTransientStatus("couldn't load that archive context — you're back on the live log.");
    poll();
  }
}

if (searchBtn && searchPanel) {
  searchBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (searchPanel.hidden) openSearchPanel(); else closeSearchPanel();
  });
  document.getElementById('searchClose').addEventListener('click', closeSearchPanel);
  scopeCurrent.addEventListener('click', () => setSearchScope('current'));
  scopeAll.addEventListener('click', () => setSearchScope('all'));
  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    runSearch(false);
  });
  searchMore.addEventListener('click', () => runSearch(true));
  // esc / tap elsewhere dismisses, same contract as the settings
  // panel (composedPath, so a re-rendered node still counts inside).
  document.addEventListener('click', (e) => {
    const path = e.composedPath ? e.composedPath() : [e.target];
    if (!searchPanel.hidden && !path.includes(searchPanel) && e.target !== searchBtn) {
      closeSearchPanel();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !searchPanel.hidden) closeSearchPanel();
  });
}
renderArchiveBar();


bootstrap();
