// Staying on the server's version, end to end: the real server on a spare port with an empty data folder. Shows
// that the server is the one source of the version and build, that the page is never cached and names its files
// under the build's own address, how each address may be cached, and that the event stream says the build first
// and then pings as an event a page can see. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-update-test-'));
const PORT = 22000 + Math.floor(Math.random() * 2000);
Object.assign(process.env, { DATA_DIR: DATA, PORT: String(PORT), HOST: '127.0.0.1', AUTO_UPDATE: '0' });
delete process.env.APP_PASSWORD;
const BASE = `http://127.0.0.1:${PORT}`, PW = 'Correct-Horse-9';
const realLog = console.log; console.log = () => {};
let BUILD, VERSION;
const head = async url => { const r = await fetch(BASE + url); return { status: r.status, cache: r.headers.get('cache-control') || '', text: await r.text() }; };

before(async () => {
  await import('../server/index.js');
  ({ BUILD, VERSION } = await import('../server/config.js'));
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/api/session'); return; } catch { await new Promise(r => setTimeout(r, 100)); } }
  throw new Error('The server did not start');
});
after(() => { console.log = realLog; setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200); });

test('the server says its version and build to everyone, uncached', async () => {
  const r = await fetch(BASE + '/api/version');
  assert.equal(r.status, 200); // before anyone signed in: the sign-in screen checks it too
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await r.json(), { version: VERSION, build: BUILD });
  assert.equal(VERSION, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.equal((await head('/api/session')).cache, 'no-store'); // every API answer
});

test('the page is never cached and loads its files from the build address', async () => {
  for (const url of ['/', '/index.html', `/?v=${BUILD}`]) {
    const page = await head(url);
    assert.equal(page.status, 200, url);
    assert.equal(page.cache, 'no-store', url);
    assert.ok(page.text.includes(`src="/b/${BUILD}/js/app.js"`) && page.text.includes(`href="/b/${BUILD}/css/app.css"`), url);
    assert.ok(!/(href|src)="\/(js|css)\//.test(page.text), `${url}: a file without the build address`);
  }
});

test('files: kept for good under the running build, checked every time anywhere else', async () => {
  const plain = fs.readFileSync(new URL('../public/js/update.js', import.meta.url), 'utf8');
  const own = await head(`/b/${BUILD}/js/update.js`);
  assert.equal(own.status, 200);
  assert.match(own.cache, /max-age=31536000, immutable/);
  assert.equal(own.text, plain);
  assert.match((await head(`/b/${BUILD}/css/app.css`)).cache, /immutable/);
  assert.match((await head(`/b/${BUILD}/js/pages/live.js`)).cache, /immutable/); // the pages the scripts import by relative path
  for (const url of ['/b/000000000000/js/update.js', '/js/update.js']) { // a page from before a restart; a page from before build addresses
    const old = await head(url);
    assert.equal(old.status, 200, url);
    assert.equal(old.cache, 'no-cache', url);
    assert.equal(old.text, plain, url);
  }
  assert.equal((await head(`/b/${BUILD}/js/nothing.js`)).status, 404);
  assert.equal((await head('/sw.js')).status, 404); // no service worker
});

test('the event stream says the build first, then pings as an event', async () => {
  const setup = await fetch(BASE + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'owner', email: 'owner@example.com', name: 'Owner', password: PW, confirm: PW }) });
  assert.equal(setup.status, 200);
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  const text = await new Promise((resolve, reject) => {
    const req = http.get(BASE + '/api/events', { headers: { Cookie: cookie } }, res => {
      let buf = '';
      res.on('data', d => { buf += d; if (buf.includes('event: ping')) { req.destroy(); resolve(buf); } });
    }).on('error', e => (e.code === 'ECONNRESET' ? 0 : reject(e)));
  });
  const hello = /event: hello\ndata: (.*)\n/.exec(text);
  assert.deepEqual(JSON.parse(hello[1]), { build: BUILD, version: VERSION });
  assert.ok(text.indexOf('event: hello') < text.indexOf('event: ping'));
  assert.match(text, /event: ping\ndata: \{\}\n\n/);
  assert.equal((await (await fetch(BASE + '/api/bootstrap', { headers: { Cookie: cookie } })).json()).version, VERSION); // what the sidebar shows
});
