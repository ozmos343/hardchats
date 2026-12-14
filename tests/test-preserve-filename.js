// preserve-filename upload option tests for hardchats (dec 13, 2026).
//
// oz: "for file uploads for it to have the option to preserve the
// filename when uploading (useful mostly for audio files)".
//
// covers: the toggle appears when a file is staged (any type, not
// just images), defaults off, persists in localStorage, rides the
// upload form as preserve_name=1 only when on (off = the form is
// exactly what it was before: file + token, no describe, no
// preserve field), and the drag-and-drop staging path gets the
// same toggle as the picker path.
//
// the page under test is the real index.html + app.js in jsdom,
// fetch stubbed at the api boundary; the up-service post is
// captured, not made. server-side sanitization/meta/disposition
// lives in the up repo's own tests.
// usage: node tests/test-preserve-filename.js   (exit 0 = all pass)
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

function makePage(captured, seedStorage) {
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
    const u = String(url);
    if (u.includes('/upload-token')) {
      return reply({ ok: true, token: 'tok', uploadUrl: 'https://up.casuconsulto.click/upload' });
    }
    if (u.startsWith('https://up.casuconsulto.click/')) {
      captured.forms.push([...opts.body.entries()].map(([k, v]) =>
        [k, v && v.name ? 'file:' + v.name : String(v)]));
      return reply({ ok: true, url: 'https://up.casuconsulto.click/audio/abc123/my%20track.mp3' });
    }
    if (u.includes('/send')) {
      captured.sends.push(JSON.parse(opts.body));
      return reply({ ok: true });
    }
    if (u.includes('/users')) return reply({ ok: true, users: [] });
    return reply({ ok: true, channels: ['#tcpdirect'], messages: [],
                   status: { state: 'online', nick: 'oz' } });
  };
  w.eval(appJs);
  return w;
}

function stageViaPicker(w, file) {
  const input = w.document.getElementById('fileInput');
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new w.Event('change', { bubbles: true }));
}
function toggle(w) {
  return w.document.querySelector('.preserve-toggle input[type="checkbox"]');
}

(async () => {
  // --- default off, toggle appears for audio, form unchanged ------------
  const cap1 = { forms: [], sends: [] };
  const w = makePage(cap1);
  await sleep(80);
  check('no toggle before anything is staged', !toggle(w));
  stageViaPicker(w, new w.File(['x'], 'my track.mp3', { type: 'audio/mpeg' }));
  await sleep(20);
  check('toggle appears when an audio file is staged', !!toggle(w));
  check('toggle defaults off', toggle(w) && toggle(w).checked === false);
  check('toggle label is lowercase preserve filename',
    !!w.document.querySelector('.preserve-toggle') &&
    /preserve filename/.test(w.document.querySelector('.preserve-toggle').textContent));
  w.document.getElementById('composer')
    .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(120);
  check('off: upload form is file+token only (no preserve, no describe)',
    cap1.forms.length === 1 &&
    JSON.stringify(cap1.forms[0]) ===
      JSON.stringify([['file', 'file:my track.mp3'], ['token', 'tok']]),
    JSON.stringify(cap1.forms));

  // --- turn it on: persists, rides the form ------------------------------
  stageViaPicker(w, new w.File(['x'], 'second song.wav', { type: 'audio/wav' }));
  await sleep(20);
  toggle(w).click();
  check('checking the toggle persists to localStorage',
    w.localStorage.getItem('preserveFilename.v1') === '1');
  w.document.getElementById('composer')
    .dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  await sleep(120);
  check('on: upload form carries preserve_name=1, still no describe',
    cap1.forms.length === 2 &&
    cap1.forms[1].some(([k, v]) => k === 'preserve_name' && v === '1') &&
    !cap1.forms[1].some(([k]) => k === 'describe'),
    JSON.stringify(cap1.forms[1]));
  const saved = w.localStorage.getItem('preserveFilename.v1');
  w.close();

  // --- persisted on + drag-and-drop staging ------------------------------
  const cap2 = { forms: [], sends: [] };
  const w2 = makePage(cap2, { 'preserveFilename.v1': saved });
  await sleep(80);
  const drop = new w2.Event('drop', { bubbles: true, cancelable: true });
  drop.dataTransfer = { files: [new w2.File(['x'], 'dropped take.m4a', { type: 'audio/mp4' })] };
  w2.document.getElementById('chatPanel').dispatchEvent(drop);
  await sleep(20);
  check('drop-staged file gets the toggle, restored checked from storage',
    !!toggle(w2) && toggle(w2).checked === true);
  toggle(w2).click();
  check('unchecking persists off',
    w2.localStorage.getItem('preserveFilename.v1') === '0');
  w2.close();

  let fail = 0;
  for (const [st, name, extra] of results) {
    if (st === 'FAIL') fail++;
    console.log(st + ' ' + name + (extra ? ' — ' + extra : ''));
  }
  console.log((results.length - fail) + '/' + results.length + ' passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
