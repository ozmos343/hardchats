// direct sqlite store + outbox long-poll (dec 18 2026, sweep
// item 8): legacy json import on first open, command semantics
// matching the retired relay shim, export round-trip (the
// rollback artifact), and the real relay holding an empty
// outbox ?wait= request until a /send wakes it.
//
// usage: node tests/test-store-outbox.js   (exit 0 = all pass)
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
let passed = 0, failed = 0;
function check(name, ok, extra) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' — ' + extra : ''));
  ok ? passed++ : failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function unitSemantics(dir) {
  const store = require(path.join(ROOT, 'api', 'bouncer', '_store.js'));
  const dbFile = path.join(dir, 'unit.sqlite');
  store.open(dbFile, null);
  check('set/get', store.command(['SET', 'k', 'v']) === 'OK' &&
    store.command(['GET', 'k']) === 'v');
  check('getdel', store.command(['GETDEL', 'k']) === 'v' &&
    store.command(['GET', 'k']) === null);
  store.command(['RPUSH', 'l', 'a', 'b', 'a', 'c']);
  check('lrange negative', JSON.stringify(store.command(['LRANGE', 'l', -2, -1])) === '["a","c"]');
  check('lrem from tail', store.command(['LREM', 'l', -1, 'a']) === 1 &&
    JSON.stringify(store.command(['LRANGE', 'l', 0, -1])) === '["a","b","c"]');
  check('lpop count', JSON.stringify(store.command(['LPOP', 'l', '2'])) === '["a","b"]');
  store.command(['SADD', 's', 'x', 'y', 'x']);
  check('sadd/smembers dedupe', store.command(['SMEMBERS', 's']).length === 2);
  check('srem', store.command(['SREM', 's', 'x']) === 1 &&
    JSON.stringify(store.command(['SMEMBERS', 's'])) === '["y"]');
  const scan = store.command(['SCAN', '0', 'MATCH', 'bouncer:*']);
  check('scan no match', scan[0] === '0' && scan[1].length === 0);
  store.command(['SET', 'bouncer:status', '{}']);
  check('scan match', store.command(['SCAN', '0', 'MATCH', 'bouncer:*'])[1]
    .includes('bouncer:status'));
  store.command(['SET', 'exp', 'v', 'PX', '30']);
  await sleep(60);
  check('px expiry lazy', store.command(['GET', 'exp']) === null);
  // pipeline atomicity: a bad command rolls the whole batch back
  let threw = false;
  try { store.pipeline([['SET', 'atomic', '1'], ['NOPE', 'x']]); } catch { threw = true; }
  check('pipeline rollback on error', threw &&
    store.command(['GET', 'atomic']) === null);
  // generation wakeup
  const gen = store.generation('bouncer:outbox');
  const waiting = store.waitFor('bouncer:outbox', gen, 5000);
  store.command(['RPUSH', 'bouncer:outbox', '{"id":"w1"}']);
  check('waitFor wakes on rpush', await waiting === true);
  check('waitFor stale gen resolves at once',
    await store.waitFor('bouncer:outbox', gen, 5000) === true);
  // waiter timers are unref'd (relay shutdown must not hang on a
  // held long-poll), so keep one ref'd handle for this check
  const keepAlive = setInterval(() => {}, 1000);
  check('waitFor timeout', await store.waitFor('bouncer:outbox',
    store.generation('bouncer:outbox'), 60) === false);
  clearInterval(keepAlive);
  store.close();
}

async function relayEndToEnd(dir) {
  const legacy = path.join(dir, 'kv.json');
  const dbFile = path.join(dir, 'store.sqlite');
  const seeded = {
    'bouncer:outbox': { type: 'list', value: [
      JSON.stringify({ id: 'seed-1', ts: 1, channel: '#tcpdirect', text: 'seeded', kind: 'message' })] },
    'bouncer:ui-channels': { type: 'set', value: ['#tcpdirect'] },
    'bouncer:push:subs': { type: 'set', value: ['{"endpoint":"https://push.example/x"}'] },
    'bouncer:status': { type: 'string', value: JSON.stringify({ nick: 'oz', ts: Date.now() }) },
  };
  fs.writeFileSync(legacy, JSON.stringify(seeded));
  const port = 18728;
  const env = {
    ...process.env,
    HARDCHATS_ROOT: ROOT,
    HARDCHATS_LISTEN: '127.0.0.1:' + port,
    HARDCHATS_DB_FILE: dbFile,
    HARDCHATS_KV_FILE: legacy,
    BOUNCER_API_TOKEN: 'daemon-test-token',
    BOUNCER_MCP_TOKEN: 'mcp-test-token',
    BOUNCER_UI_PASSCODE_HASH: 'x',
    BOUNCER_UI_SECRET: 'test-secret',
  };
  delete env.KV_REST_API_URL; delete env.KV_REST_API_TOKEN;
  const child = spawn(process.execPath,
    [path.join(ROOT, 'relay', 'server.js')],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = 'http://127.0.0.1:' + port;
  const daemon = { Authorization: 'Bearer daemon-test-token' };
  try {
    for (let i = 0; i < 50 && !log.includes('hardchats relay'); i++) await sleep(100);
    check('relay starts on sqlite store', log.includes('store=sqlite'), log.trim().split('\n')[0]);

    let r = await fetch(base + '/api/bouncer/outbox', { headers: daemon });
    let body = await r.json();
    check('legacy import logged counts only', /imported legacy json keys=4/.test(log));
    check('seeded outbox item migrated + peeked',
      r.status === 200 && body.count === 1 && body.items[0].id === 'seed-1');

    r = await fetch(base + '/kv/pipeline', { method: 'POST', headers: daemon, body: '[]' });
    check('loopback kv shim endpoint retired', r.status === 404 || r.status === 405,
      'status ' + r.status);

    r = await fetch(base + '/api/bouncer/ack', {
      method: 'POST', headers: { ...daemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['seed-1'] }),
    });
    body = await r.json();
    check('ack removes migrated item', r.status === 200 && body.acked.length === 1);

    // empty long-poll holds, then a /send wakes it fast
    const t0 = Date.now();
    const poll = fetch(base + '/api/bouncer/outbox?wait=10', { headers: daemon })
      .then((res) => res.json());
    await sleep(300);
    r = await fetch(base + '/api/bouncer/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer mcp-test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: '#tcpdirect', text: 'long-poll wake test' }),
    });
    check('send accepted', r.status === 200);
    body = await poll;
    const elapsed = Date.now() - t0;
    check('long-poll woke on send with the item',
      body.count === 1 && body.items[0].text === 'long-poll wake test',
      'elapsed ' + elapsed + 'ms waited_ms=' + body.waited_ms);
    check('long-poll held until send, not a poll interval',
      elapsed >= 280 && elapsed < 3000, elapsed + 'ms');

    // ack it, then an empty wait expires honestly
    await fetch(base + '/api/bouncer/ack', {
      method: 'POST', headers: { ...daemon, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [body.items[0].id] }),
    });
    const t1 = Date.now();
    r = await fetch(base + '/api/bouncer/outbox?wait=1', { headers: daemon });
    body = await r.json();
    check('empty long-poll expires empty after the wait',
      body.count === 0 && Date.now() - t1 >= 900, (Date.now() - t1) + 'ms');

    r = await fetch(base + '/api/bouncer/outbox?wait=5');
    check('long-poll still daemon-authed', r.status === 401);
  } finally {
    child.kill();
    await sleep(200);
  }
  // rollback artifact: export back to legacy json shape
  const exported = path.join(dir, 'exported.json');
  execFileSync(process.execPath,
    [path.join(ROOT, 'api', 'bouncer', '_store.js'), 'export', dbFile, exported]);
  const out = JSON.parse(fs.readFileSync(exported, 'utf8'));
  check('export round-trips push subs (irreplaceable rows)',
    out['bouncer:push:subs'] && out['bouncer:push:subs'].value.length === 1);
  check('export round-trips ui channels + status',
    out['bouncer:ui-channels'].value.includes('#tcpdirect') &&
    typeof out['bouncer:status'].value === 'string');
  check('export shows acked outbox empty',
    Array.isArray(out['bouncer:outbox'].value) && out['bouncer:outbox'].value.length === 0);
  check('legacy json untouched by migration',
    JSON.parse(fs.readFileSync(legacy, 'utf8'))['bouncer:outbox'].value.length === 1);
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hardchats-store-'));
  try {
    await unitSemantics(dir);
    await relayEndToEnd(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(passed + '/' + (passed + failed) + ' passed');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
