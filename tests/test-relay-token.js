// relay deploy-token route: driver writes <root>/.deploy-token and
// fetches /api/bouncer/.deploy-token back as deploy proof.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

let passed = 0, failed = 0;
function check(name, ok) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name);
  ok ? passed++ : failed++;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hardchats-relay-'));
  fs.mkdirSync(path.join(root, 'api', 'bouncer'), { recursive: true });
  fs.writeFileSync(path.join(root, 'api', 'bouncer', 'router.js'),
    'module.exports = (req, res) => res.json({ ok: true });\n');
  const port = 18727;
  const child = spawn(process.execPath,
    [path.join(__dirname, '..', 'relay', 'server.js')],
    { env: { ...process.env, HARDCHATS_ROOT: root,
             HARDCHATS_LISTEN: '127.0.0.1:' + port, HARDCHATS_KV_FILE: '' },
      stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on('data', resolve);
      child.on('exit', () => reject(new Error('relay exited early')));
      setTimeout(() => reject(new Error('relay start timeout')), 5000);
    });
    const base = 'http://127.0.0.1:' + port;
    let r = await fetch(base + '/api/bouncer/.deploy-token');
    check('token route 404 before driver writes token', r.status === 404);
    fs.writeFileSync(path.join(root, '.deploy-token'), 'hardchats-testtoken\n');
    r = await fetch(base + '/api/bouncer/.deploy-token');
    check('token route serves token text',
      r.status === 200 && (await r.text()) === 'hardchats-testtoken\n');
    // passkey ceremony lives in bownser now; probe the remaining
    // session-adoption route (stub router answers 200 on dispatch)
    r = await fetch(base + '/api/bouncer/passkey/session', { method: 'POST' });
    check('api routes still dispatch to router', r.status === 200);
  } finally {
    child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(passed + '/' + (passed + failed) + ' passed');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
