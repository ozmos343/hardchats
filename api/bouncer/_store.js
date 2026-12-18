// api/bouncer/_store.js — direct sqlite store for the bouncer api
// (dec 18 2026, architecture sweep item 8). retires the relay's
// loopback upstash-rest shim + json file: handlers call this
// in-process through _lib.js when HARDCHATS_DB_FILE is set, no
// http hop, no whole-file rewrite, every pipeline one transaction.
//
// schema: kv_keys(key, type, value, exp) for string keys (value +
// optional epoch-ms expiry, lazily expired on read as the shim
// did); kv_items(key, pos, value) rows for list/set keys, order
// preserved by pos. command surface is exactly what the handlers
// use — GET SET GETDEL DEL SADD SREM SMEMBERS RPUSH LRANGE LLEN
// LTRIM LPOP LREM SCAN PING — with the shim's semantics, so the
// migration is a storage swap, not a behavior change.
//
// migration: on first open of an empty db, if the legacy json
// file (HARDCHATS_KV_FILE, {key:{type,value,exp?}}) exists it is
// imported in one transaction and left untouched on disk as the
// pre-migration backup. rollback: export back to that json shape
// (`node _store.js export <db> <json>`), unset HARDCHATS_DB_FILE,
// redeploy the previous relay — the old shim reads the exported
// file. `node _store.js migrate <db> <legacy.json>` runs the
// import standalone (counts only printed, never values).
//
// change notification: every mutating command bumps a per-key
// generation and wakes waiters — this is what makes the daemon
// outbox long-poll (`GET /outbox?wait=25`) a push instead of a
// 300ms poll. generation is process-local, which is correct:
// one relay process owns the store.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

let db = null;
let dbFile = null;
const generations = new Map();
const waiters = new Map(); // key -> Set<{gen, resolve, timer}>

function generation(key) {
  return generations.get(key) || 0;
}

function bump(key) {
  const gen = generation(key) + 1;
  generations.set(key, gen);
  const set = waiters.get(key);
  if (!set) return;
  for (const w of [...set]) {
    if (w.gen < gen) {
      clearTimeout(w.timer);
      set.delete(w);
      w.resolve(true);
    }
  }
  if (set.size === 0) waiters.delete(key);
}

// resolves true if `key` changed after `gen`, false on timeout.
function waitFor(key, gen, ms) {
  if (generation(key) !== gen) return Promise.resolve(true);
  if (!(ms > 0)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const w = { gen, resolve, timer: null };
    w.timer = setTimeout(() => {
      const set = waiters.get(key);
      if (set) { set.delete(w); if (set.size === 0) waiters.delete(key); }
      resolve(false);
    }, ms);
    if (w.timer.unref) w.timer.unref();
    if (!waiters.has(key)) waiters.set(key, new Set());
    waiters.get(key).add(w);
  });
}

function open(file, legacyJsonFile) {
  if (db && dbFile === file) return db;
  if (db) { db.close(); db = null; }
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  db = new DatabaseSync(file);
  dbFile = file;
  try { fs.chmodSync(file, 0o600); } catch { /* perms best-effort */ }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS kv_keys (
      key TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      value TEXT,
      exp INTEGER
    );
    CREATE TABLE IF NOT EXISTS kv_items (
      key TEXT NOT NULL,
      pos INTEGER NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (key, pos)
    );
  `);
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM kv_keys').get();
  if (n === 0 && legacyJsonFile && fs.existsSync(legacyJsonFile)) {
    const counts = importLegacy(legacyJsonFile);
    console.log('hardchats store: imported legacy json keys=' + counts.keys +
      ' items=' + counts.items + ' db=' + file);
  }
  return db;
}

function close() {
  if (db) { db.close(); db = null; dbFile = null; }
}

function importLegacy(legacyJsonFile) {
  const store = JSON.parse(fs.readFileSync(legacyJsonFile, 'utf8'));
  let keys = 0; let items = 0;
  db.exec('BEGIN');
  try {
    const insKey = db.prepare(
      'INSERT INTO kv_keys (key, type, value, exp) VALUES (?, ?, ?, ?)');
    const insItem = db.prepare(
      'INSERT INTO kv_items (key, pos, value) VALUES (?, ?, ?)');
    for (const [key, e] of Object.entries(store)) {
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'string') {
        insKey.run(key, 'string', e.value == null ? null : String(e.value),
          e.exp ? Number(e.exp) : null);
        keys++;
      } else if (e.type === 'list' || e.type === 'set') {
        insKey.run(key, e.type, null, null);
        keys++;
        const values = Array.isArray(e.value) ? e.value : [];
        values.forEach((v, i) => { insItem.run(key, i, String(v)); items++; });
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { keys, items };
}

// dump back to the legacy json shape ({key:{type,value,exp?}}),
// tmp+rename, mode 600. this is the rollback artifact.
function exportJson(outFile) {
  const store = {};
  const rows = db.prepare('SELECT key, type, value, exp FROM kv_keys').all();
  const itemsOf = db.prepare(
    'SELECT value FROM kv_items WHERE key = ? ORDER BY pos');
  for (const r of rows) {
    if (r.type === 'string') {
      const e = { type: 'string', value: r.value };
      if (r.exp) e.exp = r.exp;
      store[r.key] = e;
    } else {
      store[r.key] = { type: r.type, value: itemsOf.all(r.key).map((x) => x.value) };
    }
  }
  const tmp = outFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
  fs.renameSync(tmp, outFile);
  return Object.keys(store).length;
}

function keyRow(key) {
  return db.prepare('SELECT key, type, value, exp FROM kv_keys WHERE key = ?').get(key);
}

function liveString(key) {
  const e = keyRow(key);
  if (!e || e.type !== 'string') return null;
  if (e.exp && e.exp <= Date.now()) {
    db.prepare('DELETE FROM kv_keys WHERE key = ?').run(key);
    bump(key);
    return null;
  }
  return e;
}

function itemsOf(key) {
  return db.prepare('SELECT value FROM kv_items WHERE key = ? ORDER BY pos')
    .all(key).map((r) => r.value);
}

function ensureKey(key, type) {
  const e = keyRow(key);
  if (!e) {
    db.prepare('INSERT INTO kv_keys (key, type, value, exp) VALUES (?, ?, NULL, NULL)')
      .run(key, type);
    return { key, type, value: null, exp: null };
  }
  return e;
}

// rewrite a list/set key's rows wholesale; lists here are capped
// (500 msgs/channel, outbox small), so this stays cheap and the
// pos bookkeeping can never drift.
function writeItems(key, type, values) {
  ensureKey(key, type);
  db.prepare('DELETE FROM kv_items WHERE key = ?').run(key);
  const ins = db.prepare('INSERT INTO kv_items (key, pos, value) VALUES (?, ?, ?)');
  values.forEach((v, i) => ins.run(key, i, v));
}

function rangeOf(list, start, stop) {
  const n = list.length;
  let a = Number(start); let b = Number(stop);
  if (a < 0) a = Math.max(n + a, 0);
  if (b < 0) b = n + b;
  if (b >= n) b = n - 1;
  if (a > b || a >= n) return [];
  return list.slice(a, b + 1);
}

function command(cmd) {
  if (!db) throw new Error('store not open');
  const [name, ...args] = cmd.map((a) => (typeof a === 'string' ? a : String(a)));
  const key = args[0];
  switch (name.toUpperCase()) {
    case 'PING': return 'PONG';
    case 'GET': {
      const e = liveString(key);
      return e ? e.value : null;
    }
    case 'GETDEL': {
      const e = liveString(key);
      if (!e) return null;
      db.prepare('DELETE FROM kv_keys WHERE key = ?').run(key);
      bump(key);
      return e.value;
    }
    case 'SET': {
      let exp = null;
      for (let i = 2; i < args.length - 1; i++) {
        const opt = args[i].toUpperCase();
        if (opt === 'EX') exp = Date.now() + Number(args[i + 1]) * 1000;
        else if (opt === 'PX') exp = Date.now() + Number(args[i + 1]);
      }
      db.prepare('DELETE FROM kv_items WHERE key = ?').run(key);
      db.prepare(`INSERT INTO kv_keys (key, type, value, exp) VALUES (?, 'string', ?, ?)
                  ON CONFLICT(key) DO UPDATE SET type = 'string',
                    value = excluded.value, exp = excluded.exp`)
        .run(key, args[1], exp);
      bump(key);
      return 'OK';
    }
    case 'DEL': {
      let n = 0;
      for (const k of args) {
        const r = db.prepare('DELETE FROM kv_keys WHERE key = ?').run(k);
        db.prepare('DELETE FROM kv_items WHERE key = ?').run(k);
        if (r.changes) { n++; bump(k); }
      }
      return n;
    }
    case 'SADD': {
      const values = itemsOf(key);
      let n = 0;
      for (const v of args.slice(1)) if (!values.includes(v)) { values.push(v); n++; }
      if (n) { writeItems(key, 'set', values); bump(key); }
      else ensureKey(key, 'set');
      return n;
    }
    case 'SREM': {
      if (!keyRow(key)) return 0;
      const before = itemsOf(key);
      const values = before.filter((v) => !args.slice(1).includes(v));
      if (values.length !== before.length) { writeItems(key, 'set', values); bump(key); }
      return before.length - values.length;
    }
    case 'SMEMBERS': {
      const e = keyRow(key);
      return e && e.type === 'set' ? itemsOf(key) : [];
    }
    case 'RPUSH': {
      const values = itemsOf(key);
      values.push(...args.slice(1));
      writeItems(key, 'list', values);
      bump(key);
      return values.length;
    }
    case 'LRANGE': {
      const e = keyRow(key);
      return e && e.type === 'list' ? rangeOf(itemsOf(key), args[1], args[2]) : [];
    }
    case 'LLEN': {
      const e = keyRow(key);
      return e && e.type === 'list' ? itemsOf(key).length : 0;
    }
    case 'LTRIM': {
      const e = keyRow(key);
      if (e && e.type === 'list') {
        writeItems(key, 'list', rangeOf(itemsOf(key), args[1], args[2]));
        bump(key);
      }
      return 'OK';
    }
    case 'LPOP': {
      const e = keyRow(key);
      if (!e || e.type !== 'list') return args[1] !== undefined ? [] : null;
      const values = itemsOf(key);
      if (values.length === 0) return args[1] !== undefined ? [] : null;
      if (args[1] === undefined) {
        const v = values.shift();
        writeItems(key, 'list', values);
        bump(key);
        return v;
      }
      const out = values.splice(0, Number(args[1]));
      writeItems(key, 'list', values);
      bump(key);
      return out;
    }
    case 'LREM': {
      const e = keyRow(key);
      if (!e || e.type !== 'list') return 0;
      const count = Number(args[1]); const val = args[2];
      let removed = 0;
      let values;
      if (count >= 0) {
        const limit = count === 0 ? Infinity : count;
        values = itemsOf(key).filter((v) => {
          if (v === val && removed < limit) { removed++; return false; }
          return true;
        });
      } else {
        const limit = -count;
        const kept = [];
        const all = itemsOf(key);
        for (let i = all.length - 1; i >= 0; i--) {
          if (all[i] === val && removed < limit) { removed++; continue; }
          kept.unshift(all[i]);
        }
        values = kept;
      }
      if (removed) { writeItems(key, 'list', values); bump(key); }
      return removed;
    }
    case 'SCAN': {
      // single-shot scan: cursor always completes. MATCH glob only.
      let pattern = '*';
      for (let i = 1; i < args.length - 1; i++) {
        if (args[i].toUpperCase() === 'MATCH') pattern = args[i + 1];
      }
      const re = new RegExp('^' + pattern.split('*')
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      const keys = db.prepare('SELECT key FROM kv_keys').all()
        .map((r) => r.key).filter((k) => re.test(k));
      return ['0', keys];
    }
    default:
      throw new Error('unsupported store command ' + name);
  }
}

// one pipeline = one transaction (the shim applied commands
// sequentially with per-command errors; atomic is strictly
// safer for ingest/send batches and handlers already treat a
// pipeline failure as one 502).
function pipeline(commands) {
  db.exec('BEGIN');
  try {
    const out = commands.map((cmd) => command(cmd));
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { open, close, command, pipeline, generation, waitFor, exportJson };

if (require.main === module) {
  const [op, dbPath, jsonPath] = process.argv.slice(2);
  if ((op !== 'migrate' && op !== 'export') || !dbPath || !jsonPath) {
    console.error('usage: node _store.js migrate|export <db-file> <legacy-json-file>');
    process.exit(2);
  }
  open(dbPath, op === 'migrate' ? jsonPath : null);
  if (op === 'export') {
    console.log('exported keys=' + exportJson(jsonPath) + ' to ' + jsonPath);
  } else {
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM kv_keys').get();
    console.log('migrate ok: keys=' + n + ' db=' + dbPath);
  }
  close();
}
