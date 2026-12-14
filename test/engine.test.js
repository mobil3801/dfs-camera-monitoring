// The central AI engine, end to end: the real server on a spare port with an empty data folder, two test-pattern
// cameras with AI on, and a local stand-in for the AI provider that counts every call it gets. Shows that the AI
// runs on the server alone, one worker per camera, and that the number of browsers changes nothing about how many
// AI calls are made. Then event-driven monitoring on cameras whose picture the test controls (snapshot URLs served
// here): no AI call while the picture is still, calls while it moves, none once it is still again; and, on a camera
// with a long interval, that the start and the end of a movement are looked at at once with the looks the camera
// has in hand, and that a movement that goes on waits for the interval.
// Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { WebSocket } from 'ws';
import { encode, GW, GH } from '../server/motion.js';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-engine-test-'));
const PORT = 20000 + Math.floor(Math.random() * 2000), AI_PORT = PORT + 1;
Object.assign(process.env, { DATA_DIR: DATA, PORT: String(PORT), HOST: '127.0.0.1', OPENROUTER_BASE_URL: `http://127.0.0.1:${AI_PORT}`, OPENROUTER_API_KEY: 'test-key' });
delete process.env.APP_PASSWORD;
const BASE = `http://127.0.0.1:${PORT}`, PW = 'Correct-Horse-9', INTERVAL = 5, WINDOW_MS = 16000;
const realLog = console.log; console.log = () => {};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- cameras whose picture the test controls ----------
// A 640 x 360 scene of gray squares (one per cell of the motion grid), and the same scene with a bright figure
// in one of six places. Each camera (scenes: /door.jpg, /gate.jpg) has its own moving: the figure walks, a place
// per snapshot; else the still scene, byte for byte.
const picture = at => {
  const w = GW * 10, h = GH * 10, data = new Uint8Array(w * h * 4);
  let seed = 9;
  const shade = Uint8Array.from({ length: GW * GH }, () => 60 + ((seed = (seed * 1664525 + 1013904223) >>> 0) >>> 25));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const cx = Math.floor(x / 10), cy = Math.floor(y / 10), figure = at !== null && cx >= 6 + at * 8 && cx < 14 + at * 8 && cy >= 12 && cy < 26;
    data.fill(figure ? 245 : shade[cy * GW + cx], (y * w + x) * 4, (y * w + x) * 4 + 3); data[(y * w + x) * 4 + 3] = 255;
  }
  return encode(data, w, h, 90);
};
const still = picture(null), walk = [0, 1, 2, 3, 4, 5].map(picture);
const scenes = { door: { moving: false, n: 0 }, gate: { moving: false, n: 0 } };

// ---------- the AI provider's stand-in ----------
// calls: one entry per request, with the camera its prompt names and the hash of the picture it carries.
const calls = [];
const ai = http.createServer((req, res) => {
  if (req.url === '/models') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":[]}');
  const shown = scenes[/^\/(\w+)\.jpg$/.exec(req.url)?.[1]];
  if (shown) return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(shown.moving ? walk[shown.n++ % walk.length] : still);
  let body = ''; req.on('data', d => { body += d; });
  req.on('end', () => {
    const user = JSON.parse(body).messages.at(-1).content, text = typeof user === 'string' ? user : user.find(p => p.type === 'text')?.text || '';
    const image = typeof user === 'string' ? '' : user.find(p => p.type === 'image_url')?.image_url.url || '';
    calls.push({ t: Date.now(), cam: /Camera: "([^"]+)"/.exec(text)?.[1] || '', image: image && crypto.createHash('sha1').update(image).digest('hex') });
    const content = JSON.stringify({ description: `scene ${calls.length}`, people: 1, vehicles: 0, objects: [], tags: ['test'], rules: [] });
    setTimeout(() => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ model: 'mock', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })), 400);
  });
});
const callsOf = (name, from = 0, to = Infinity) => calls.filter(c => c.cam === name && c.t >= from && c.t < to).length;
// A camera's calls in a time window follow its interval and nothing else: never more than the interval allows, and
// no two closer together than the interval (frames come once a second, so a window holds a call or two less at times).
function followsInterval(name, from, to, what) {
  const ts = calls.filter(c => c.cam === name && c.t >= from && c.t < to).map(c => c.t);
  const most = Math.ceil((to - from) / 1000 / INTERVAL) + 1, gaps = ts.slice(1).map((t, i) => t - ts[i]);
  assert.ok(ts.length >= 2 && ts.length <= most, `${name}, ${what}: ${ts.length} calls, the interval allows ${most}`);
  assert.ok(Math.min(...gaps) >= INTERVAL * 1000 - 400, `${name}, ${what}: two calls only ${Math.min(...gaps)} ms apart`);
}

// ---------- browsers ----------
// One tab: an event stream and a video socket (the live grid). jar: its browser's session cookie; tabs of the same
// browser share one jar, another browser or device has its own.
function browser(tab, jar = { cookie: '' }) {
  const call = async (method, url, body) => {
    const res = await fetch(BASE + url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(jar.cookie ? { Cookie: jar.cookie } : {}), 'X-Client': tab }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) jar.cookie = set.split(';')[0];
    return { status: res.status, data: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() };
  };
  const b = { tab, events: [], get: u => call('GET', u), post: (u, body = {}) => call('POST', u, body), put: (u, body) => call('PUT', u, body) };
  b.listen = () => new Promise((resolve, reject) => {
    b.req = http.get(BASE + '/api/events', { headers: { Cookie: jar.cookie } }, res => {
      let buf = '';
      res.on('data', d => {
        buf += d;
        for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
          const type = /^event: (.+)$/m.exec(buf.slice(0, i))?.[1], data = /^data: (.+)$/m.exec(buf.slice(0, i))?.[1];
          if (type) b.events.push({ at: Date.now(), type, raw: data, data: JSON.parse(data) });
          if (type === 'hello') resolve();
        }
      });
    }).on('error', reject);
  });
  b.watch = camIds => new Promise((resolve, reject) => {
    b.frames = 0;
    b.ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Cookie: jar.cookie } });
    b.ws.on('open', () => { b.ws.send(JSON.stringify({ op: 'sub', items: camIds.map(camId => ({ camId, profile: 'sub' })) })); resolve(); });
    b.ws.on('message', (m, binary) => { if (binary) b.frames++; });
    b.ws.on('error', reject);
  });
  b.close = () => { b.req?.destroy(); b.ws?.close(); };
  b.obs = () => b.events.filter(e => e.type === 'observation');
  return b;
}
const admin = browser('tab-admin');
// Three devices (sessions), each with the console open in two tabs.
const jars = [{ cookie: '' }, { cookie: '' }, { cookie: '' }];
const browsers = Array.from({ length: 6 }, (_, i) => browser(`tab-${i}`, jars[i >> 1]));
let site, cams;
const q = () => `?siteId=${site}`;
const status = async () => (await admin.get('/api/status' + q())).data;

before(async () => {
  await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r));
  await import('../server/index.js');
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/api/session'); return; } catch { await sleep(100); } }
  throw new Error('The server did not start');
});
after(() => { console.log = realLog; setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200); });

test('setup: two AI cameras, continuous looks every 5 s', async () => {
  assert.equal((await admin.post('/api/auth/setup', { username: 'owner', email: 'owner@example.com', name: 'Owner', password: PW, confirm: PW })).status, 200);
  site = (await admin.get('/api/bootstrap')).data.siteId;
  // Continuous mode: every camera is looked at every interval, so the number of calls to expect is known.
  const saved = await admin.put('/api/settings' + q(), { analysis: { enabled: true, defaultIntervalSec: INTERVAL, noRuleIntervalSec: INTERVAL, motionGate: false, verifyMatches: false, plateZoom: false } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  cams = [];
  for (const name of ['Front', 'Back']) cams.push((await admin.post('/api/cameras' + q(), { name, sourceType: 'demo', ai: { enabled: true, intervalSec: INTERVAL } })).data);
  assert.ok(cams.every(c => c.id && c.ai.enabled));
});

test('with no browser connected: the AI runs, one worker and one AI stream per camera', async () => {
  // Nothing is asked of the server from here until the window ends: no page, no stream, no socket.
  for (let i = 0; i < 150 && !(callsOf('Front') && callsOf('Back')); i++) await sleep(200);
  assert.ok(callsOf('Front') && callsOf('Back'), 'both cameras were analyzed without any browser');
  const from = Date.now(); await sleep(WINDOW_MS); const to = Date.now();
  for (const name of ['Front', 'Back']) followsInterval(name, from, to, 'no browser');
  const st = await status();
  assert.equal(st.ai.engine.viewers, 0, 'no browser was listening');
  assert.equal(st.ai.engine.workers, 2);
  for (const c of cams) assert.equal(st.pipelines.filter(p => p.key === `${c.id}:ai`).length, 1, 'one AI stream per camera');
  assert.deepEqual(Object.keys(st.ai.cameras).sort(), cams.map(c => c.id).sort());
});

test('six browsers on three devices: no more AI calls, identical results everywhere', async () => {
  // Every device signs in once; every tab has the event stream and the live grid.
  for (let i = 0; i < 6; i += 2) assert.equal((await browsers[i].post('/api/login', { username: 'owner', password: PW })).status, 200);
  await Promise.all(browsers.map(b => b.listen()));
  await Promise.all(browsers.map(b => b.watch(cams.map(c => c.id))));
  // Each one loads the console and keeps asking for the status, as an open page does.
  const poll = setInterval(() => browsers.forEach(b => { b.get('/api/bootstrap' + q()); b.get('/api/status' + q()); }), 1000);
  const from = Date.now(); await sleep(WINDOW_MS); const to = Date.now();
  clearInterval(poll);
  for (const name of ['Front', 'Back']) followsInterval(name, from, to, 'six browsers');
  const st = await status();
  assert.equal(st.ai.engine.viewers, 6);
  assert.equal(st.ai.engine.workers, 2, 'still one worker per camera');
  for (const c of cams) assert.equal(st.pipelines.filter(p => p.key === `${c.id}:ai`).length, 1, 'still one AI stream per camera');
  assert.ok(browsers.every(b => b.frames > 0), 'every browser got live video');
  // Every browser got the same observations, byte for byte.
  const live = browsers.map(b => new Map(b.obs().filter(e => e.at >= from + 500 && e.at < to).map(e => [e.data.id, e.raw])));
  assert.ok(live[0].size >= 4, `observations arrived (${live[0].size})`);
  for (const m of live.slice(1)) assert.deepEqual([...m], [...live[0]]);
  assert.equal(new Set(browsers.flatMap(b => b.obs().map(e => e.data.model))).size, 1);
});

test('a browser that connects later gets each camera\'s latest result at once, without an AI call', async () => {
  const late = browser('tab-late');
  await late.post('/api/login', { username: 'owner', password: PW });
  const before = calls.length, known = new Set(browsers[0].obs().map(e => e.data.id));
  await late.listen(); await sleep(300);
  const got = late.obs();
  late.close();
  assert.deepEqual(got.map(e => e.data.camId).sort(), cams.map(c => c.id).sort());
  assert.ok(got.every(e => known.has(e.data.id)), 'they are results the others already have');
  // A camera's scheduled look can fall in these 300 ms (both cameras' at times: they run in step). A look that
  // connecting caused would come sooner after the camera's last one than its interval allows.
  for (const c of calls.slice(before)) {
    const last = calls.slice(0, before).findLast(x => x.cam === c.cam);
    assert.ok(!last || c.t - last.t >= INTERVAL * 1000 - 400, `connecting asked the AI nothing (${c.cam}: a call ${c.t - (last?.t || 0)} ms after its last)`);
  }
});

test('a settings change reaches every browser, and the engine follows it', async () => {
  browsers.forEach(b => { b.events.length = 0; });
  const rev = (await browsers[0].get('/api/settings' + q())).data.rev;
  const saved = await browsers[0].put('/api/settings' + q(), { rev, analysis: { enabled: false } });
  assert.equal(saved.status, 200);
  await sleep(300);
  for (const b of browsers) {
    const e = b.events.find(x => x.type === 'config');
    assert.ok(e, `${b.tab} was told`);
    assert.deepEqual(e.data, { siteId: site, what: 'settings', by: browsers[0].tab });
    assert.equal((await b.get('/api/settings' + q())).data.analysis.enabled, false, 'every browser reads the same settings');
  }
  // A save made from the settings as they were before is refused: nobody puts old values back.
  assert.equal((await browsers[3].put('/api/settings' + q(), { rev, analysis: { defaultIntervalSec: 60 } })).status, 409);
  // The engine stopped: no worker, and no call once the looks in flight are done.
  await sleep(1500);
  assert.equal((await status()).ai.engine.workers, 0);
  const n = calls.length; await sleep(INTERVAL * 1000 + 1000);
  assert.equal(calls.length, n, 'AI analysis off: no AI call');
});

test('Analyze now by five users at once is one AI call with one result for all', async () => {
  const n = calls.length;
  const got = await Promise.all(browsers.slice(0, 5).map(b => b.post(`/api/cameras/${cams[0].id}/analyze` + q())));
  assert.ok(got.every(r => r.status === 200), JSON.stringify(got[0].data));
  assert.equal(calls.length - n, 1, 'one call');
  assert.equal(new Set(got.map(r => r.data.observation.id)).size, 1, 'one observation');
  // A moment later the fresh result still answers; every browser also got it as an event.
  assert.equal((await browsers[5].post(`/api/cameras/${cams[0].id}/analyze` + q())).data.observation.id, got[0].data.observation.id);
  assert.equal(calls.length - n, 1);
  await sleep(200);
  for (const b of browsers) assert.ok(b.obs().some(e => e.data.id === got[0].data.observation.id));
  const e = (await status()).ai.engine;
  assert.ok(e.joined >= 4 && e.reused >= 1, JSON.stringify(e));
});

test('every browser closed: the engine keeps running, and no picture was ever sent twice', async () => {
  const rev = (await admin.get('/api/settings' + q())).data.rev;
  assert.equal((await admin.put('/api/settings' + q(), { rev, analysis: { enabled: true } })).status, 200);
  browsers.forEach(b => b.close());
  await sleep(1000);
  const from = Date.now(); await sleep(INTERVAL * 2000 + 2000); const to = Date.now();
  assert.ok(callsOf('Front', from, to) >= 1 && callsOf('Back', from, to) >= 1, 'both cameras are analyzed with nobody connected');
  const st = await status();
  assert.equal(st.ai.engine.viewers, 0);
  assert.equal(st.ai.engine.workers, 2);
  // Per camera: the two test patterns are the same picture, frame for frame.
  const images = calls.filter(c => c.image).map(c => `${c.cam}:${c.image}`);
  assert.ok(images.length >= 10);
  assert.equal(new Set(images).size, images.length, 'each analyzed frame of a camera went to the AI once');
});

test('event-driven monitoring: idle while the picture is still, analyzed while it moves, idle again after', async () => {
  // Its own mode is "on motion", whatever the site's; its picture is this test's (the snapshot URL above).
  const door = (await admin.post('/api/cameras' + q(), { name: 'Door', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/door.jpg`, ai: { enabled: true, intervalSec: INTERVAL, detect: { mode: 'motion' } } })).data;
  assert.ok(door.id, JSON.stringify(door));
  const state = async () => (await status()).ai.cameras[door.id];
  for (let i = 0; i < 100 && !(await state())?.lastFrameAt; i++) await sleep(200);
  assert.ok((await state())?.lastFrameAt, 'its AI stream sends frames');
  // Still: two intervals and more, and not one call.
  await sleep(INTERVAL * 2000 + 1000);
  let st = await state();
  assert.equal(callsOf('Door'), 0, 'a still camera makes no AI call');
  assert.deepEqual([st.onMotion, st.eventAt, st.motionEvents, st.runs], [true, 0, 0, 0], 'it is idle');
  // Someone walks in: the event begins and the first look is made at once, then one per interval while they walk.
  let from = Date.now(); scenes.door.moving = true;
  for (let i = 0; i < 50 && !callsOf('Door', from); i++) await sleep(100);
  const first = calls.find(c => c.cam === 'Door' && c.t >= from);
  assert.ok(first && first.t - from < 3500, `the first look comes with the movement (${first ? first.t - from : 'none in 5 000'} ms after it began)`);
  await sleep(INTERVAL * 2000 + 2000);
  st = await state();
  assert.ok(st.eventAt >= from && st.motionEvents === 1, `it is in a motion event (${JSON.stringify([st.eventAt - from, st.motionEvents])})`);
  followsInterval('Door', from, Date.now(), 'while it moves');
  // They stop: the last of the movement is looked at, then nothing more is sent.
  scenes.door.moving = false;
  await sleep(INTERVAL * 1000 + 3000);
  const done = callsOf('Door');
  await sleep(INTERVAL * 2000 + 1000);
  st = await state();
  assert.equal(callsOf('Door') - done, 0, 'no AI call after the movement ended');
  assert.deepEqual([st.eventAt, st.motionEvents, st.busy], [0, 1, false], 'the event is over: idle again');
  // New movement: a new event, looked at at once.
  from = Date.now(); scenes.door.moving = true;
  for (let i = 0; i < 50 && !callsOf('Door', from); i++) await sleep(100);
  scenes.door.moving = false;
  st = await state();
  assert.ok(callsOf('Door', from) >= 1 && st.motionEvents === 2, `monitoring resumes with new movement (${callsOf('Door', from)} calls, ${st.motionEvents} events)`);
});

test('looks in hand: the start and the end of a movement are looked at at once, whatever the interval, and never more often than it allows', async () => {
  // A camera with an interval of its own, four times the others': one look every 20 s is what it may cost.
  const SLOW = 20, rev = (await admin.get('/api/settings' + q())).data.rev;
  assert.equal((await admin.put('/api/settings' + q(), { rev, analysis: { cameraIntervals: true } })).status, 200);
  const began = Date.now();
  const gate = (await admin.post('/api/cameras' + q(), { name: 'Gate', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/gate.jpg`, ai: { enabled: true, intervalSec: SLOW, detect: { mode: 'motion' } } })).data;
  assert.equal(gate.ai?.intervalSec, SLOW, JSON.stringify(gate));
  const state = async () => (await status()).ai.cameras[gate.id];
  const looks = () => calls.filter(c => c.cam === 'Gate').map(c => c.t);
  // The camera's looks once it has made n of them, or after ms at the latest.
  const until = async (n, ms) => { for (const end = Date.now() + ms; looks().length < n && Date.now() < end;) await sleep(100); return looks(); };
  for (let i = 0; i < 100 && !(await state())?.lastFrameAt; i++) await sleep(200);
  assert.ok((await state())?.lastFrameAt, 'its AI stream sends frames');
  await sleep(4000);
  assert.deepEqual([looks().length, (await state()).inHand], [0, 2], 'a still camera makes no AI call, and has its two looks in hand');
  // Someone walks through for 4 s: the first look comes with the movement, as on any camera...
  let from = Date.now(); scenes.gate.moving = true;
  let ts = await until(1, 5000);
  assert.ok(ts.length === 1 && ts[0] - from < 3500, `the first look comes with the movement (${ts.length ? ts[0] - from : 'none in 5 000'} ms after it began)`);
  await sleep(Math.max(0, from + 4000 - Date.now()));
  scenes.gate.moving = false; const stopped = Date.now();
  // ...and the look at the end of it comes once the picture is still, not at the next interval, 20 s after the first.
  ts = await until(2, 12000);
  assert.equal(ts.length, 2, 'the end of the movement is looked at');
  assert.ok(ts[1] - ts[0] >= 4600 && ts[1] - stopped < 8000 && ts[1] - ts[0] < SLOW * 1000 - 5000, `...with a look in hand, soon after it ended (${ts[1] - ts[0]} ms after the first look, ${ts[1] - stopped} ms after the movement stopped)`);
  // Both looks in hand are used. The event ends, and no further look is made.
  assert.equal((await state()).inHand, 0, 'both looks in hand are used');
  for (let i = 0; i < 100 && (await state()).eventAt; i++) await sleep(200);
  assert.deepEqual([(await state()).eventAt, looks().length], [0, 2], 'the event is over: idle again, with no further look');
  // One interval after the first look the camera has a look in hand again: a new movement is looked at at once,
  // though its last look is not an interval old.
  await sleep(Math.max(0, ts[0] + SLOW * 1000 + 1500 - Date.now()));
  from = Date.now(); scenes.gate.moving = true;
  ts = await until(3, 5000);
  assert.ok(ts.length === 3 && ts[2] - from < 3500 && ts[2] - ts[1] < SLOW * 1000 - 400, `a new movement is looked at at once (${ts.length} looks, the third ${ts[2] - from} ms after it began, ${ts[2] - ts[1]} ms after the second)`);
  // It goes on, and no look is in hand: the next one waits for the interval, as it always did.
  await sleep(8000);
  scenes.gate.moving = false;
  const most = Math.floor((Date.now() - began) / 1000 / SLOW) + 2;
  assert.equal(looks().length, 3, 'a movement that goes on is looked at once per interval');
  assert.ok(looks().length <= most, `never more than one look per interval and the two in hand (${looks().length} looks, at most ${most})`);
});
