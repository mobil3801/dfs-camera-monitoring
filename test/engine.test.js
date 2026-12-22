// The central AI engine, end to end: the real server on a spare port with an empty data folder, two test-pattern
// cameras ticked in an alert rule (and a third in none, which the AI never looks at), and a local stand-in for the AI provider that counts every call it gets. Shows that the AI
// runs on the server alone, one worker per camera an enabled rule has ticked, that the number of browsers changes
// nothing about how many AI calls are made, and that turning the rule off stops its cameras' AI calls. Then event-driven monitoring on cameras whose picture the test controls (snapshot URLs served
// here): no AI call while the picture is still, calls while it moves, one look at the still picture once the event
// is over and none after it, with every browser told when the event and each look begin and end; and, on a camera with a long
// interval, that the start and the end of a movement are looked at at once with the looks the camera has in hand,
// and that a movement that goes on waits for the interval. Then license plates: read by the server's plate reader, with
// no AI call, on the cameras ticked on the Vehicles page (one in no rule: no AI
// worker), whatever a rule about vehicles ticks, on no other camera of the site, and on none while the Vehicles page's switch is off (the plate reader
// then reads nothing); the AI is never asked for a plate. With them the AI agents: each enabled rule is one, named
// after it, with a sub-agent named after each camera ticked in it, and a camera's agents share each look's call while
// they ask the same model (one call per model otherwise, each with its own agents' rules). Last, what keeps a camera busy (someone in view, a rule
// match, an object tied to a rule; never a "no", however sure, nor a vehicle that is only in view), the person
// check (it learns on every look, then skips the movements in an empty view it finds nobody in), that the
// clean-up deletes a frame nothing points to, also before its retention, and that a POS exception gets the camera
// of its register one look at once, with the transaction in the prompt. And the look's video: every look goes to the
// AI as one picture and a short MP4 of the moments around it, a look whose video the provider refuses fails, and a
// model whose list entry does not say it takes video is not asked. And a rule's match below the rule's minimum
// confidence: no alert and no check; a match from it: an alert, counted in the Reports funnel; a theft match with no
// item seen being taken: a check, or nothing.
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
Object.assign(process.env, { DATA_DIR: DATA, PORT: String(PORT), HOST: '127.0.0.1', OPENROUTER_BASE_URL: `http://127.0.0.1:${AI_PORT}` });
delete process.env.APP_PASSWORD;
const BASE = `http://127.0.0.1:${PORT}`, PW = 'Correct-Horse-9', INTERVAL = 5, WINDOW_MS = 16000;
// The person check's detector (server/detector.js): a stand-in, so no model is downloaded. It finds a person in
// every frame while someone is true, nobody while it is false; while objects is set, what that gives (the looks on
// cues: people who walk; the license plates: a car). Its plate reader reads PLATE on every vehicle it is given and
// counts them (plateRuns). Imported once DATA_DIR is set (config.js reads it).
const detector = { someone: true, objects: null, plateRuns: 0 };
const { noteItems, notePeople } = await import('../server/track.js');
// Someone in view of the person tracker, with an item it saw them take (item: a theft match is an alert only with one: analyzer.js untaken).
const someone = (camId, item = true) => { const t = Date.now(), box = [0.3, 0.3, 0.2, 0.5]; notePeople(camId, t, [{ id: 'A', since: 1, box }]); if (item) noteItems(camId, t, [{ id: 1, label: 'Merchandise: bottle · A', name: 'Merchandise', who: 'A', box: [0.4, 0.5, 0.02, 0.05] }]); };
(await import('../server/detector.js')).useDetector((jpeg, o) => o.plates ? (detector.plateRuns++, { plates: [{ box: [0.4, 0.6, 0.12, 0.05], score: 0.9, text: PLATE, chars: [...PLATE].map(() => 0.97), conf: 0.96 }] })
  : detector.objects ? detector.objects() : detector.someone ? [{ label: 'person', score: 0.9, box: [0.3, 0.3, 0.2, 0.5] }] : []);
const realLog = console.log; console.log = () => {};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- cameras whose picture the test controls ----------
// A 640 x 360 scene of gray squares (one per cell of the motion grid), and the same scene with a bright figure
// in one of six places. Each camera (scenes: /door.jpg, /gate.jpg, /yard.jpg, /aisle.jpg, /till.jpg, /shelf.jpg, /lot.jpg, /shop.jpg, /curb.jpg) has its own moving: the figure walks, a place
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
const scenes = Object.fromEntries(['door', 'gate', 'yard', 'aisle', 'till', 'shelf', 'hall', 'nook', 'lot', 'shop', 'curb'].map(name => [name, { moving: false, n: 0 }]));

// ---------- the AI provider's stand-in ----------
// calls: one entry per request, with the camera its prompt names, the hash of the picture it carries, whether
// the prompt names a license plate at all, the prompt's text and the model asked.
// failing: a camera's next calls fail (left: how many of them, afterMs: how long the provider takes to say so).
// CAR_CAMS: on these cameras the stand-in sees a car and gives its plate, unasked (as some models do).
// EMPTY_CAMS: on these it sees nobody (everywhere else one person).
// A rule's text (the reading the server asks for when a rule is saved) is one about vehicles when it names plates,
// one about concealing goods when its words are. ANSWERS: on these cameras the stand-in answers the first rule (R1)
// with this verdict ({ matched, confidence }); everywhere else no rule matches. OBJECTS: the objects it gives on a camera.
// A call that asks the model COMPARE.model (compare: true; Settings → AI models → Compare a model) is answered after
// COMPARE.ms with COMPARE.answer for R1.
// failing[cam].status: the HTTP status of the failed calls (500 when none is given).
// LISTED: the models the stand-in lists, each as one that takes video (listed: a look goes only to such a model).
// REFUSE.video: it refuses a call that carries a video. A call's entry also has how many pictures it carried (images)
// and its video (an MP4, or null).
const listed = (id, video = true) => ({ id, name: id, context_length: 1000, architecture: { input_modalities: video ? ['text', 'image', 'video'] : ['text', 'image'], output_modalities: ['text'] }, pricing: {} });
// PLATE_TOLD: the one place a look's prompt may speak of plates: where it says that a vehicle's box drawn on the
// picture carries the plate the server's own reader read (look-marks.js legend). That tells the AI a plate; it asks for none.
const PLATE_TOLD = /and followed by its license plate when the server's plate reader read it/;
const calls = [], failing = {}, CAR_CAMS = ['Lot', 'Shop'], PLATE = 'KJB4471', EMPTY_CAMS = new Set(), ANSWERS = {}, OBJECTS = {}, COMPARE = { model: 'test/compare', ms: 400, answer: null }, LISTED = ['test/vision', 'test/plates', 'test/quiet', 'test/compare'].map(id => listed(id)), REFUSE = { video: false };
const ai = http.createServer((req, res) => {
  const shown = scenes[/^\/(\w+)\.jpg$/.exec(req.url)?.[1]];
  if (shown) return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(shown.moving ? walk[shown.n++ % walk.length] : still);
  if (req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: LISTED })); // a model list (/models, /models/user)
  let body = ''; req.on('data', d => { body += d; });
  req.on('end', () => {
    const sent = JSON.parse(body);
    const user = sent.messages.at(-1).content, text = typeof user === 'string' ? user : user.find(p => p.type === 'text')?.text || '';
    // The first picture, as base64, in the message's parts (the OpenAI format).
    const image = (typeof user === 'string' ? '' : user.find(p => p.type === 'image_url')?.image_url.url.replace(/^data:image\/jpeg;base64,/, '')) || '';
    const cam = /Camera: "([^"]+)"/.exec(text)?.[1] || '', compare = sent.model === COMPARE.model, down = compare ? null : failing[cam];
    const parts = typeof user === 'string' ? [] : user, clip = parts.find(p => p.type === 'video_url')?.video_url.url || '', MP4 = 'data:video/mp4;base64,';
    calls.push({ t: Date.now(), cam, compare, images: parts.filter(p => p.type === 'image_url').length, video: clip.startsWith(MP4) ? Buffer.from(clip.slice(MP4.length), 'base64') : null, image: image && crypto.createHash('sha1').update(image).digest('hex'), plate: /\bplate\b/i.test(text.replace(PLATE_TOLD, '')), text, model: sent.model });
    if (REFUSE.video && clip) return res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"This model does not support video input."}}');
    if (down?.left) { down.left--; return setTimeout(() => res.writeHead(down.status || 500, { 'Content-Type': 'application/json' }).end('{"error":{"message":"The model is down"}}'), down.afterMs); }
    const car = CAR_CAMS.includes(cam);
    const content = JSON.stringify(text.startsWith('An operator wrote this alert rule')
      ? { detect: /\bconceals\b/.test(text) ? 'a shopper conceals merchandise' : 'two vehicles collide', mark: 'auto', notify: null, alert: true, plates: /Rule: "[^"]*\bplates?\b/i.test(text), understood: 'ok', ...(text.includes('"local":') && { local: (n => ({ covers: n ? 'all' : 'no', number: n ? +n[1] : null, seconds: null }))(/Rule: "[^"]*?(\d+) or more people/.exec(text)) }) }
      : { description: `scene ${calls.length}`, people: EMPTY_CAMS.has(cam) ? 0 : 1, vehicles: car ? 1 : 0, objects: car ? [{ label: 'car', box: [0.3, 0.3, 0.3, 0.3], attributes: 'white suv', plate: PLATE }] : OBJECTS[cam] || [], tags: ['test'], rules: (compare ? COMPARE.answer : ANSWERS[cam]) ? [{ id: 'R1', evidence: 'a hand to a pocket', summary: 'A shopper put an item in a pocket.', ...(compare ? COMPARE.answer : ANSWERS[cam]) }] : [] });
    setTimeout(() => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ model: 'mock', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })), compare ? COMPARE.ms : 400);
  });
});
// A look's call is sent once its video is made: the video waits for the moments after the look's frame, 2 s at most
// (analyzer.js CLIP_WAIT_MS), and two ffmpeg runs make it. A look at the newest frame is sent that much later than
// one at an older frame: two calls can be this much closer together than their looks, and a look's call comes this
// much after it began.
const VIDEO_MS = 3000;
const callsOf = (name, from = 0, to = Infinity) => calls.filter(c => c.cam === name && !c.compare && c.t >= from && c.t < to).length;
// A camera's calls in a time window follow its interval and nothing else: never more than the interval allows, and
// no two closer together than the interval (frames come once a second, so a window holds a call or two less at times;
// VIDEO_MS: what a look's video can take).
function followsInterval(name, from, to, what) {
  const ts = calls.filter(c => c.cam === name && c.t >= from && c.t < to).map(c => c.t);
  const most = Math.ceil((to - from) / 1000 / INTERVAL) + 1, gaps = ts.slice(1).map((t, i) => t - ts[i]);
  assert.ok(ts.length >= 2 && ts.length <= most, `${name}, ${what}: ${ts.length} calls, the interval allows ${most}`);
  assert.ok(Math.min(...gaps) >= INTERVAL * 1000 - 400 - VIDEO_MS, `${name}, ${what}: two calls only ${Math.min(...gaps)} ms apart`);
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
let site, cams, spare, watchRule;
const q = () => `?siteId=${site}`;
// The alert rule that has the test's cameras ticked: the AI analyzes only the cameras of an enabled rule. Its text
// never matches (the stand-in's looks match no rule). watch: more cameras ticked in it.
const watch = async (...ids) => {
  const r = await admin.put(`/api/rules/${watchRule.id}` + q(), { cameraIds: [...watchRule.cameraIds, ...ids] });
  assert.equal(r.status, 200, JSON.stringify(r.data)); watchRule = r.data;
};
const status = async () => (await admin.get('/api/status' + q())).data;

before(async () => {
  await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r));
  await import('../server/index.js');
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/api/session'); return; } catch { await sleep(100); } }
  throw new Error('The server did not start');
});
// The run ends here even when the data folder cannot be deleted yet (an alert clip still being recorded into it holds
// a file open on Windows): an error in this timer would be the test runner's to report, and the server would run on.
after(() => { console.log = realLog; setTimeout(() => { try { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 3 }); } catch {} process.exit(); }, 200); });

test('setup: two cameras in an alert rule, one in none, continuous looks every 5 s', async () => {
  assert.equal((await admin.post('/api/auth/setup', { username: 'owner', email: 'owner@example.com', name: 'Owner', password: PW, confirm: PW })).status, 200);
  site = (await admin.get('/api/bootstrap')).data.siteId;
  // The site's own AI key and vision model (there is no default provider or model). Continuous mode: every camera is
  // looked at every interval, so the number of calls to expect is known. The AI looks at every interval of a movement
  // (lookMode 'motion') on the cameras on motion; the last test turns the looks on cues on.
  const saved = await admin.put('/api/settings' + q(), { openrouter: { apiKey: 'test-key', model: 'test/vision' }, analysis: { defaultIntervalSec: INTERVAL, motionGate: false, plateZoom: false, lookMode: 'motion' } });
  assert.equal(saved.data.analysis?.lookMode ?? (await admin.get('/api/settings' + q())).data.analysis.lookMode, 'motion');
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  cams = [];
  for (const name of ['Front', 'Back']) cams.push((await admin.post('/api/cameras' + q(), { name, sourceType: 'demo', ai: { intervalSec: INTERVAL } })).data);
  spare = (await admin.post('/api/cameras' + q(), { name: 'Spare', sourceType: 'demo', ai: { intervalSec: INTERVAL } })).data;
  assert.ok([...cams, spare].every(c => c.id && c.ai && !('enabled' in c.ai)), 'a camera has no AI switch of its own');
  watchRule = (await admin.post('/api/rules' + q(), { name: 'Watch', prompt: 'Someone climbs over the counter.', cameraIds: cams.map(c => c.id) })).data;
  assert.deepEqual(watchRule.cameraIds, cams.map(c => c.id), JSON.stringify(watchRule));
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
  assert.deepEqual([callsOf('Spare'), st.pipelines.some(p => p.key === `${spare.id}:ai`)], [0, false], 'a camera in no alert rule: no AI call, no AI stream');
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
    assert.ok(!last || c.t - last.t >= INTERVAL * 1000 - 400 - VIDEO_MS, `connecting asked the AI nothing (${c.cam}: a call ${c.t - (last?.t || 0)} ms after its last)`);
  }
});

test('a settings change reaches every browser; with the alert rule off, the engine stops', async () => {
  browsers.forEach(b => { b.events.length = 0; });
  const rev = (await browsers[0].get('/api/settings' + q())).data.rev;
  const saved = await browsers[0].put('/api/settings' + q(), { rev, analysis: { retentionDays: 6 } });
  assert.equal(saved.status, 200);
  await sleep(300);
  for (const b of browsers) {
    const e = b.events.find(x => x.type === 'config');
    assert.ok(e, `${b.tab} was told`);
    assert.deepEqual(e.data, { siteId: site, what: 'settings', by: browsers[0].tab });
    assert.equal((await b.get('/api/settings' + q())).data.analysis.retentionDays, 6, 'every browser reads the same settings');
  }
  // A save made from the settings as they were before is refused: nobody puts old values back.
  assert.equal((await browsers[3].put('/api/settings' + q(), { rev, analysis: { defaultIntervalSec: 60 } })).status, 409);
  // The rule off: its cameras are in no enabled rule, so the engine stops: no worker, and no call once the looks in
  // flight are done.
  assert.equal((await admin.put(`/api/rules/${watchRule.id}` + q(), { enabled: false })).status, 200);
  await sleep(1500);
  assert.equal((await status()).ai.engine.workers, 0);
  const n = calls.length; await sleep(INTERVAL * 1000 + 1000);
  assert.equal(calls.length, n, 'no enabled rule: no AI call');
});

test('Analyze now by five users at once is one AI call with one result for all', async () => {
  // A look needs its video, and the server holds video only of a camera an active rule watches: the rule is on
  // again, and the camera's own looks go on meanwhile (one every 5 s: one more call at most in these seconds).
  const off = await browsers[0].post(`/api/cameras/${cams[0].id}/analyze` + q());
  assert.equal(off.status, 502, JSON.stringify(off.data));
  assert.match(off.data.error, /No video for this look, so it was not made: the server holds no video of this camera/);
  const on = Date.now();
  assert.equal((await admin.put(`/api/rules/${watchRule.id}` + q(), { enabled: true })).status, 200);
  for (let i = 0; i < 150 && !callsOf('Front', on); i++) await sleep(200);
  assert.ok(callsOf('Front', on), 'the camera is looked at again: ' + JSON.stringify((await status()).ai).slice(0, 1500));
  const from = Date.now(), mine = () => callsOf('Front', from);
  const got = await Promise.all(browsers.slice(0, 5).map(b => b.post(`/api/cameras/${cams[0].id}/analyze` + q())));
  assert.ok(got.every(r => r.status === 200), JSON.stringify(got[0].data));
  assert.ok(!('video' in got[0].data), 'the result goes to the browser without the look\'s video');
  assert.ok(mine() >= 1 && mine() <= 2, `one call for the five (${mine()} calls of the camera, its own look included)`);
  assert.equal(new Set(got.map(r => r.data.observation.id)).size, 1, 'one observation');
  // A moment later the fresh result still answers; every browser also got it as an event.
  const n = mine();
  assert.equal((await browsers[5].post(`/api/cameras/${cams[0].id}/analyze` + q())).data.observation.id, got[0].data.observation.id);
  assert.ok(mine() - n <= 1, 'no call for it');
  await sleep(200);
  for (const b of browsers) assert.ok(b.obs().some(e => e.data.id === got[0].data.observation.id));
  const e = (await status()).ai.engine;
  assert.ok(e.joined >= 4 && e.reused >= 1, JSON.stringify(e));
});

test('every browser closed: the engine keeps running, and no picture was ever sent twice', async () => {
  assert.equal((await admin.put(`/api/rules/${watchRule.id}` + q(), { enabled: true })).status, 200);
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
  const door = (await admin.post('/api/cameras' + q(), { name: 'Door', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/door.jpg`, ai: { intervalSec: INTERVAL, detect: { mode: 'motion' } } })).data;
  assert.ok(door.id, JSON.stringify(door));
  await watch(door.id);
  const state = async () => (await status()).ai.cameras[door.id];
  // What a browser is told about this camera: its state (on: in a motion event since t; busy: a look at it is in
  // flight) and its results (still: of the still picture after an event).
  await admin.listen();
  const told = type => admin.events.filter(e => e.type === type && e.data.camId === door.id).map(e => e.data);
  for (let i = 0; i < 100 && !(await state())?.lastFrameAt; i++) await sleep(200);
  assert.ok((await state())?.lastFrameAt, 'its AI stream sends frames');
  // Still: two intervals and more, and not one call.
  await sleep(INTERVAL * 2000 + 1000);
  let st = await state();
  assert.equal(callsOf('Door'), 0, 'a still camera makes no AI call');
  assert.deepEqual([st.onMotion, st.eventAt, st.motionEvents, st.runs], [true, 0, 0, 0], 'it is idle');
  assert.equal(told('motion').length, 0, 'no browser was told of an event');
  // Someone walks in: the event begins and the first look is made at once, then one per interval while they walk.
  let from = Date.now(); scenes.door.moving = true;
  for (let i = 0; i < 90 && !callsOf('Door', from); i++) await sleep(100);
  const first = calls.find(c => c.cam === 'Door' && c.t >= from);
  assert.ok(first && first.t - from < 3500 + VIDEO_MS, `the first look comes with the movement (${first ? first.t - from : 'none in 5 000'} ms after it began)`);
  await sleep(INTERVAL * 2000 + 2000);
  st = await state();
  assert.ok(st.eventAt >= from && st.motionEvents === 1, `it is in a motion event (${JSON.stringify([st.eventAt - from, st.motionEvents])})`);
  followsInterval('Door', from, Date.now(), 'while it moves');
  // The browsers were told when the event began and as each look began, and one that connects now is told that the
  // camera is in an event.
  let states = told('motion');
  assert.deepEqual(states[0], { camId: door.id, on: true, t: st.eventAt, busy: false }, 'the browsers were told that the event began');
  assert.ok(states.every(m => m.on && m.t === st.eventAt) && states.some(m => m.busy), `...and of the looks in it (${JSON.stringify(states.map(m => m.busy))})`);
  const late = browser('tab-late-door');
  await late.post('/api/login', { username: 'owner', password: PW });
  await late.listen(); await sleep(300); late.close();
  const lateTold = late.events.filter(e => e.type === 'motion' && e.data.camId === door.id).map(e => e.data);
  assert.ok(lateTold.length >= 1 && lateTold.every(m => m.on && m.t === st.eventAt), `a browser that connects during the event is told too (${JSON.stringify(lateTold)})`);
  // They stop: the last of the movement is looked at, and the event ends. That look saw someone (the stand-in always
  // does), so the still picture is looked at once: its result is what the camera shows while it is idle.
  scenes.door.moving = false;
  for (let i = 0; i < 150 && (await state()).eventAt; i++) await sleep(200);
  for (let i = 0; i < 50 && !told('observation').some(o => o.still); i++) await sleep(200);
  const results = told('observation').map(o => !!o.still);
  assert.deepEqual([results.at(-1), results.filter(Boolean).length], [true, 1], `the still picture after the event was looked at, once (${JSON.stringify(results)})`);
  // Then nothing more is sent.
  const done = callsOf('Door');
  await sleep(INTERVAL * 2000 + 1000);
  st = await state();
  assert.equal(callsOf('Door') - done, 0, 'no AI call after the still look');
  assert.deepEqual([st.eventAt, st.motionEvents, st.busy], [0, 1, false], 'the event is over: idle again');
  // The browsers were told that the event ended, and of every look as it began and ended, the still look too.
  states = told('motion');
  const off = states.findIndex(m => !m.on);
  assert.ok(off > 0 && states.slice(0, off).every(m => m.on) && states.slice(off).every(m => !m.on && m.t >= states[0].t), `the browsers were told that the event ended (${JSON.stringify(states.map(m => m.on))})`);
  assert.deepEqual([states.filter(m => m.busy).length, states.at(-1).busy, states.slice(off).some(m => m.busy)], [callsOf('Door'), false, true], 'each look was told as it began and ended, the still look while the camera was idle');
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
  const gate = (await admin.post('/api/cameras' + q(), { name: 'Gate', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/gate.jpg`, ai: { intervalSec: SLOW, detect: { mode: 'motion' } } })).data;
  assert.equal(gate.ai?.intervalSec, SLOW, JSON.stringify(gate));
  await watch(gate.id);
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
  let ts = await until(1, 5000 + VIDEO_MS);
  assert.ok(ts.length === 1 && ts[0] - from < 3500 + VIDEO_MS, `the first look comes with the movement (${ts.length ? ts[0] - from : 'none in 5 000'} ms after it began)`);
  await sleep(Math.max(0, from + 4000 - Date.now()));
  scenes.gate.moving = false; const stopped = Date.now();
  // ...and the look at the end of it comes once the picture is still, not at the next interval, 20 s after the first.
  ts = await until(2, 12000);
  assert.equal(ts.length, 2, 'the end of the movement is looked at');
  assert.ok(ts[1] - ts[0] >= 4600 - VIDEO_MS && ts[1] - stopped < 8000 && ts[1] - ts[0] < SLOW * 1000 - 5000, `...with a look in hand, soon after it ended (${ts[1] - ts[0]} ms after the first look, ${ts[1] - stopped} ms after the movement stopped)`);
  // Both looks in hand are used. The event ends, and no further look is made: the look at the still picture waits
  // until the camera has both in hand again, so it never takes the first look of a new movement.
  assert.equal((await state()).inHand, 0, 'both looks in hand are used');
  for (let i = 0; i < 100 && (await state()).eventAt; i++) await sleep(200);
  assert.deepEqual([(await state()).eventAt, looks().length], [0, 2], 'the event is over: idle again, with no further look');
  // One interval after the first look the camera has a look in hand again: a new movement is looked at at once,
  // though its last look is not an interval old.
  await sleep(Math.max(0, ts[0] + SLOW * 1000 + 1500 - Date.now()));
  from = Date.now(); scenes.gate.moving = true;
  ts = await until(3, 5000 + VIDEO_MS);
  assert.ok(ts.length === 3 && ts[2] - from < 3500 + VIDEO_MS && ts[2] - ts[1] < SLOW * 1000 - 400 + VIDEO_MS, `a new movement is looked at at once (${ts.length} looks, the third ${ts[2] - from} ms after it began, ${ts[2] - ts[1]} ms after the second)`);
  // It goes on, and no look is in hand: the next one waits for the interval, as it always did.
  await sleep(8000);
  scenes.gate.moving = false;
  const most = Math.floor((Date.now() - began) / 1000 / SLOW) + 2;
  assert.equal(looks().length, 3, 'a movement that goes on is looked at once per interval');
  assert.ok(looks().length <= most, `never more than one look per interval and the two in hand (${looks().length} looks, at most ${most})`);
});

test('a failed look is made again within seconds: with its own frame when it failed fast or nothing moved since, on the newer movement when it failed slowly', async () => {
  const realWarn = console.warn; console.warn = () => {}; // the three failed calls of this test
  const yard = (await admin.post('/api/cameras' + q(), { name: 'Yard', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/yard.jpg`, ai: { intervalSec: INTERVAL, detect: { mode: 'motion' } } })).data;
  assert.ok(yard.id, JSON.stringify(yard));
  await watch(yard.id);
  const state = async () => (await status()).ai.cameras[yard.id];
  const looks = () => calls.filter(c => c.cam === 'Yard');
  const until = async (n, ms) => { for (const end = Date.now() + ms; looks().length < n && Date.now() < end;) await sleep(100); return looks(); };
  // The time of the frame the camera's newest result is of (a look that worked leaves one result).
  const seen = new Set();
  const frameOf = async what => {
    let fresh = [];
    for (let i = 0; i < 30 && !fresh.length; i++) { await sleep(200); fresh = (await admin.get(`/api/observations${q()}&camId=${yard.id}`)).data.filter(o => !seen.has(o.id)); }
    assert.equal(fresh.length, 1, `${what}: one new result`);
    seen.add(fresh[0].id); return fresh[0].t;
  };
  for (let i = 0; i < 100 && !(await state())?.lastFrameAt; i++) await sleep(200);
  assert.ok((await state())?.lastFrameAt, 'its AI stream sends frames');
  await sleep(3000);
  // The pictures are compared as sent: without the server's marks on them, which are drawn anew for each call from
  // what the person tracker knows of the frame's moment by then (more at the second call than at the first).
  assert.equal((await admin.put('/api/settings' + q(), { analysis: { lookMarks: false } })).status, 200);
  // The provider refuses the first look at once: its frame is looked at again 3 s later, though the picture moves on.
  failing.Yard = { left: 1, afterMs: 0 }; scenes.yard.moving = true;
  let ls = await until(2, 12000);
  assert.equal(ls.length, 2, 'the failed look is made again');
  assert.ok(ls[1].t - ls[0].t >= 2600 - VIDEO_MS && ls[1].t - ls[0].t < INTERVAL * 1000, `...within seconds, not an interval later (${ls[1].t - ls[0].t} ms after the failed look)`);
  assert.equal(ls[1].image, ls[0].image, '...with the picture of the failed look');
  assert.ok(await frameOf('the look made again') < ls[0].t, '...whose frame it is');
  // The provider takes 11 s to fail the next look, and the picture moves all that time: the look that follows is
  // made at once, on the movement of the moment, not on the frame from before the failed call.
  failing.Yard = { left: 1, afterMs: 11000 };
  ls = await until(4, 11000 + INTERVAL * 1000 + 5000 + 2 * VIDEO_MS);
  assert.equal(ls.length, 4, 'a look follows the one that failed slowly');
  assert.ok(ls[3].t - ls[2].t >= 11000 && ls[3].t - ls[2].t < 13500 + VIDEO_MS, `...as soon as it failed (${ls[3].t - ls[2].t} ms after it began)`);
  assert.ok(await frameOf('the look after the slow failure') > ls[2].t, '...on a frame newer than the failed look');
  // The movement goes on for a moment and ends, and the look at the end of it fails slowly too: nothing has moved
  // since, so its own frame is looked at again, old as it is. That frame is the only picture of the movement there is.
  await sleep(2500);
  failing.Yard = { left: 1, afterMs: 11000 }; scenes.yard.moving = false;
  ls = await until(6, 11000 + INTERVAL * 2000 + 6000 + 2 * VIDEO_MS);
  assert.equal(ls.length, 6, 'the look at the end of the movement is made again');
  assert.ok(ls[5].t - ls[4].t >= 11000 && ls[5].t - ls[4].t < 13500 + VIDEO_MS, `...as soon as it failed (${ls[5].t - ls[4].t} ms after it began)`);
  assert.ok(await frameOf('the closing look made again') < ls[4].t, '...with its own frame, as nothing moved since');
  const st = await state();
  assert.deepEqual([st.runs, st.errors], [3, 3], 'three looks failed, and each was made good by the look after it');
  assert.equal((await admin.put('/api/settings' + q(), { analysis: { lookMarks: true } })).status, 200);
  console.warn = realWarn;
});

test('license plates: the server reads them on the cameras ticked on the Vehicles page, on no other camera, whatever the rules are', async () => {
  // Three cameras whose picture moves, each with a car in view (the server's detector finds one in every picture),
  // whose plate the AI gives on two of them every time, unasked: Lot and Shop in an alert rule that is not about
  // vehicles, and Curb in no rule at all.
  const camera = name => admin.post('/api/cameras' + q(), { name, sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/${name.toLowerCase()}.jpg`, ai: { intervalSec: INTERVAL } }).then(r => r.data);
  const [lot, shop, curb] = await Promise.all(['Lot', 'Shop', 'Curb'].map(camera));
  assert.ok(lot.id && shop.id && curb.id, JSON.stringify([lot, shop, curb]));
  let car = [0.3, 0.4, 0.3, 0.3];
  detector.objects = () => [{ label: 'person', score: 0.9, box: [0.1, 0.3, 0.1, 0.4] }, { label: 'car', score: 0.9, box: car }];
  for (const name of ['lot', 'shop', 'curb']) scenes[name].moving = true;
  await watch(lot.id, shop.id);
  const started = Date.now();
  const looksOf = (name, from) => calls.filter(c => c.cam === name && c.t >= from);
  // Both cameras looked at (and their results stored) since `from`.
  const bothSeen = async from => { for (let i = 0; i < 100 && !CAR_CAMS.every(n => looksOf(n, from).length); i++) await sleep(200); await sleep(1000); };
  const vehicles = async () => (await admin.get('/api/vehicles' + q())).data;
  // The plate log once it lists PLATE on the camera, or as it is after ms.
  const logged = async (cam, ms = 20000) => { let v; for (const end = Date.now() + ms; !(v = await vehicles()).items.some(x => x.plate === PLATE && x.cams.includes(cam.id)) && Date.now() < end;) await sleep(300); return v; };
  const objectsOf = async cam => (await admin.get(`/api/observations${q()}&camId=${cam.id}`)).data.flatMap(o => o.objects);
  // A rule about vehicles with no camera ticked: it watches no camera, so none reads plates (both are still analyzed
  // for the other rule).
  const rule = (await admin.post('/api/rules' + q(), { name: 'Vehicle', prompt: 'Recognize the vehicle number plates and store them to the Vehicles page. Alert only on a collision.', cameraIds: [] })).data;
  assert.ok(rule.id, JSON.stringify(rule));
  let read;
  for (let i = 0; i < 50 && read?.plates === undefined; i++) { await sleep(100); read = (await admin.get('/api/rules' + q())).data.find(r => r.id === rule.id).actions; }
  assert.equal(read.plates, true, `the rule's text is read as one about vehicles (${JSON.stringify(read)})`);
  await bothSeen(Date.now());
  let v = await vehicles();
  assert.deepEqual([v.total, v.reading, detector.plateRuns], [0, [], 0], 'no camera is ticked: no plate is read, and no camera reads plates');
  // The rule gets one camera: a rule about vehicles makes no camera read plates.
  assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { cameraIds: [lot.id] })).status, 200);
  const ticked = Date.now() + 500; // the looks from here carry the Vehicle rule (one on its way when it was ticked may not)
  await bothSeen(ticked);
  v = await vehicles();
  assert.deepEqual([v.total, v.reading, detector.plateRuns], [0, [], 0], 'a camera ticked in a rule about vehicles reads no plate');
  // That camera ticked on the Vehicles page (with a camera of no site, which is not kept): it reads plates, with
  // the server's plate reader; the other still does not.
  const tickedAt = Date.now();
  const plateCams = async ids => { const r = await admin.put('/api/settings' + q(), { analysis: { plateCameras: ids } }); assert.equal(r.status, 200); return r.data.analysis.plateCameras; };
  assert.deepEqual(await plateCams([lot.id, 'no-such-camera', lot.id]), [lot.id], 'the list keeps the site\'s own cameras, each once');
  v = await logged(lot);
  assert.deepEqual([v.total, v.items[0]?.plate, v.items[0]?.cams, v.reading], [1, PLATE, [lot.id], [lot.id]], 'Vehicles lists the plate from the ticked camera alone, and names that camera as the one reading');
  assert.ok(detector.plateRuns > 0, 'the plate was read by the server\'s plate reader');
  const told = admin.events.filter(e => e.type === 'plate' && e.at >= tickedAt).map(e => e.data);
  assert.ok(told.length && told.every(d => d.camId === lot.id && d.plates.includes(PLATE)), 'the browsers are told when a plate is logged (an open Vehicles page reloads), for the reading camera only');
  await bothSeen(Date.now());
  assert.ok(CAR_CAMS.every(n => looksOf(n, started).every(c => !c.plate)), 'the AI is never asked for a plate, on the reading camera neither');
  for (const cam of [lot, shop]) {
    const seen = await objectsOf(cam);
    assert.ok(seen.some(o => o.label === 'car') && seen.every(o => !o.plate), `${cam.name} still lists the car, without the plate the model gave unasked`);
  }
  // Curb into the Outside group: the group makes no camera read plates. Ticked on the Vehicles page it reads them
  // too, in no rule and with no AI call (a reader of its own, no AI worker: the live tiles show no AI on it).
  assert.equal((await admin.put(`/api/cameras/${curb.id}` + q(), { area: 'Outside' })).status, 200);
  assert.deepEqual((await vehicles()).reading, [lot.id], 'an Outside camera that is not ticked reads no plates');
  await plateCams([lot.id, curb.id]);
  v = await logged(curb);
  assert.ok(v.items[0]?.cams.includes(curb.id), `a ticked camera in no rule reads plates (${JSON.stringify(v.items)})`);
  assert.deepEqual([[...v.reading].sort(), callsOf('Curb'), (await status()).ai.cameras[curb.id]], [[lot.id, curb.id].sort(), 0, undefined], 'named as reading, with no AI call and no AI worker');
  assert.ok(!v.items[0].cams.includes(shop.id), 'the camera in neither still reads no plate');
  // The AI agents: each enabled rule is one, named after it, and each camera ticked in it is one of its sub-agents,
  // named after the camera. Lot's two agents ask the same (default) model, so they share each look's one call, which
  // carries both rules, each judged as its own agent's.
  const agents = async () => (await status()).ai.agents;
  let ag = await agents();
  assert.deepEqual([ag[rule.id]?.name, Object.entries(ag[rule.id]?.cameras || {}).map(([id, c]) => [id, c.name])], ['Vehicle', [[lot.id, 'Lot']]], 'the Vehicle rule is an agent with one sub-agent, named after the camera ticked in it');
  assert.deepEqual([ag[watchRule.id]?.name, ag[watchRule.id]?.cameras[lot.id]?.name, ag[watchRule.id]?.cameras[shop.id]?.name], ['Watch', 'Lot', 'Shop'], 'the Watch rule is an agent with a sub-agent for each camera ticked in it');
  assert.ok(ag[rule.id].cameras[lot.id].runs > 0 && ag[watchRule.id].cameras[lot.id].runs > 0, 'both of Lot\'s sub-agents made its looks');
  assert.ok(looksOf('Lot', ticked).every(c => c.text.includes('"Watch":') && c.text.includes('"Vehicle":') && c.text.includes('the task of its own agent')), 'Lot\'s agents share each look\'s call, with both rules in it, each its own agent\'s');
  assert.ok(looksOf('Shop', ticked).every(c => c.text.includes('"Watch":') && !c.text.includes('"Vehicle":') && c.text.includes('agent for one alert rule')), 'Shop\'s one agent judges its one rule');
  // The Vehicle agent given a model of its own: Lot's looks are then one call per model, each with its own agents'
  // rules only. Back on Default, one call a look again.
  assert.equal((await admin.put('/api/settings' + q(), { agents: { models: { [rule.id]: 'test/plates' } } })).status, 200);
  assert.deepEqual((await admin.get('/api/settings' + q())).data.agents, { models: { [rule.id]: 'test/plates' } }, 'only the agent\'s model is stored');
  const split = Date.now() + 500;
  await bothSeen(split);
  const own = looksOf('Lot', split).filter(c => c.model === 'test/plates'), shared = looksOf('Lot', split).filter(c => c.model === 'test/vision');
  assert.ok(own.length && shared.length, `a call per model (${JSON.stringify(looksOf('Lot', split).map(c => c.model))})`);
  assert.ok(own.every(c => c.text.includes('"Vehicle":') && !c.text.includes('"Watch":')), 'the Vehicle agent\'s call: its rule alone');
  assert.ok(shared.every(c => c.text.includes('"Watch":') && !c.text.includes('"Vehicle":')), 'the Watch agent\'s call: its rule alone');
  assert.ok(looksOf('Shop', split).every(c => c.model === 'test/vision'), 'a camera the Vehicle agent does not watch keeps its one call');
  assert.equal((await admin.put('/api/settings' + q(), { agents: { models: { [rule.id]: '' } } })).status, 200);
  assert.deepEqual((await admin.get('/api/settings' + q())).data.agents, { models: {} }, 'Default is stored as no entry');
  // The site's License plate reading switch (Vehicles page) off: no camera reads plates and the plate reader gets no
  // picture, though a car it has not read yet drives up on every camera; on again: it reads that car.
  assert.equal((await admin.put('/api/settings' + q(), { analysis: { plateReading: false } })).status, 200);
  assert.deepEqual((await vehicles()).reading, [], 'switched off, no camera reads plates');
  await sleep(1500); // a plate picture on its way when the switch went off
  car = [0.02, 0.05, 0.2, 0.2];
  const before = detector.plateRuns;
  await sleep(6000);
  assert.equal(detector.plateRuns, before, 'switched off, the plate reader reads nothing, on either ticked camera');
  assert.ok(looksOf('Lot', Date.now() - 6000).length, '...while the AI still looks at the ticked camera for its rules');
  assert.equal((await admin.put('/api/settings' + q(), { analysis: { plateReading: true } })).status, 200);
  assert.deepEqual([...(await vehicles()).reading].sort(), [lot.id, curb.id].sort(), 'switched on again, both cameras read plates');
  for (let end = Date.now() + 20000; detector.plateRuns === before && Date.now() < end;) await sleep(300);
  assert.ok(detector.plateRuns > before, 'switched on again, the plate reader reads the new car');
  // The rule switched off: both cameras go on reading plates; what was read stays.
  assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { enabled: false })).status, 200);
  v = await vehicles();
  assert.deepEqual([v.total, [...v.reading].sort()], [1, [lot.id, curb.id].sort()], 'with the rule off the ticked cameras still read plates');
  ag = await agents();
  assert.ok(!(rule.id in ag) && watchRule.id in ag, 'a rule turned off has no agent; the others keep theirs');
  // Curb back inside, the pictures still and the detector back to a person alone, for the tests after this one.
  assert.equal((await admin.put(`/api/cameras/${curb.id}` + q(), { area: 'Inside' })).status, 200);
  assert.deepEqual([...(await vehicles()).reading].sort(), [lot.id, curb.id].sort(), 'back in the Inside group, it still reads plates');
  assert.deepEqual(await plateCams([]), [], 'no camera ticked');
  assert.deepEqual((await vehicles()).reading, [], 'with none ticked, no camera reads plates');
  for (const name of ['lot', 'shop', 'curb']) scenes[name].moving = false;
  detector.objects = null;
});

test('the person check: it learns on every look, then a movement in an empty view goes to the AI only when it finds someone', async () => {
  // A camera on motion whose one rule needs someone in view (the built-in intrusion rule), at every hour of the day
  // (its own hours are 22:00 to 06:00 New York time: outside them it watches no camera, and the test saw no look).
  const aisle = (await admin.post('/api/cameras' + q(), { name: 'Aisle', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/aisle.jpg`, ai: { intervalSec: INTERVAL, detect: { mode: 'motion' } } })).data;
  assert.ok(aisle.id, JSON.stringify(aisle));
  const intrusion = (await admin.get('/api/rules' + q())).data.find(r => r.key === 'intrusion');
  assert.equal((await admin.put(`/api/rules/${intrusion.id}` + q(), { enabled: true, cameraIds: [aisle.id], schedule: { mode: 'always', start: '22:00', end: '06:00' } })).status, 200);
  const check = async () => (await status()).ai.cameras[aisle.id]?.check;
  const callsSince = async (from, n, ms) => { for (const end = Date.now() + ms; callsOf('Aisle', from) < n && Date.now() < end;) await sleep(100); return callsOf('Aisle', from); };
  // Learning: someone walks about, the AI sees them and the check finds them in every look's frame.
  scenes.aisle.moving = true;
  assert.ok(await callsSince(0, 3, 30000) >= 3, 'the moving camera is looked at');
  await sleep(1000);
  let c = await check();
  assert.deepEqual([c.state, c.samples >= 2, c.found], ['learning', true, 100], `it learns from every look (${JSON.stringify(c)})`);
  // While it learns it decides nothing: when it finds nobody, the AI is asked all the same, and that counts against it.
  detector.someone = false;
  let from = Date.now();
  assert.ok(await callsSince(from, 2, 15000) >= 2, 'a check that finds nobody does not stop a look while it learns');
  await sleep(1000);
  c = await check();
  assert.ok(c.state === 'learning' && c.found < 100 && c.skipped === 0, `what it missed is in its record (${JSON.stringify(c)})`);
  // It has proven itself (its record, as the server keeps it, says so), and the view is empty for the AI too: the
  // look after the one that saw nobody waits for the check, which finds nobody: no more AI calls.
  const { db } = await import('../server/db.js');
  Object.assign(db.checks[aisle.id], { hit: 100, miss: 0 });
  EMPTY_CAMS.add('Aisle');
  from = Date.now();
  assert.ok(await callsSince(from, 1, 15000) >= 1, 'a look sees the empty view');
  await sleep(1500);
  const quiet = Date.now();
  await sleep(INTERVAL * 2000 + 1000);
  c = await check();
  assert.equal(callsOf('Aisle', quiet), 0, 'no AI call while the check finds nobody in the moving picture');
  assert.ok(c.state === 'on' && c.skipped >= 1 && c.runs >= 1, `the looks it skipped are counted (${JSON.stringify(c)})`);
  // Someone comes in: the check finds them and the AI is asked at once.
  detector.someone = true; EMPTY_CAMS.delete('Aisle');
  from = Date.now();
  assert.ok(await callsSince(from, 1, 20000) >= 1, 'a movement the check finds someone in goes to the AI');
  scenes.aisle.moving = false;
  assert.equal((await admin.put(`/api/rules/${intrusion.id}` + q(), { enabled: false })).status, 200);
});

test('what keeps a camera busy: someone in view, a rule match or an object tied to a rule; never a "no" or a parked car', async () => {
  const { keepsBusy } = await import('../server/analyzer.js');
  const look = o => keepsBusy({ people: 0, vehicles: 0, objects: [], rules: [], ...o });
  const no = confidence => ({ id: 'r1', matched: false, confidence }), car = { label: 'car', box: [0.8, 0.2, 0.2, 0.2], rules: [] };
  assert.equal(look({ rules: [no(0.9), no(0.3)] }), false, 'a rule that did not match, however sure the model was');
  assert.equal(look({ vehicles: 1, objects: [car] }), false, 'a vehicle that is only in view');
  assert.equal(look({ people: 1 }), true, 'someone in view');
  assert.equal(look({ rules: [{ id: 'r1', matched: true, confidence: 0.7 }] }), true, 'a rule that matched');
  assert.equal(look({ vehicles: 1, objects: [{ ...car, rules: ['r1'] }] }), true, 'a vehicle a rule ties to itself');
  assert.equal(look({ objects: [{ label: 'cash', box: [0.4, 0.5, 0.05, 0.03], rules: ['r2'] }] }), true, 'tracked cash');
});

test('the clean-up deletes a frame nothing points to, also one whose observation the cap dropped before its retention', async () => {
  const { cleanup } = await import('../server/analyzer.js');
  const { observations } = await import('../server/db.js');
  const FRAMES_DIR = (await import('../server/config.js')).siteDir(site, 'images');
  const dir = path.join(FRAMES_DIR, 'c_cleanup'), file = t => path.join(dir, `${t}.jpg`);
  // An hour old with no observation left (the cap dropped it), an hour old with its observation, and one saved just now.
  const dropped = Date.now() - 3600e3, kept = dropped + 1, fresh = Date.now();
  fs.mkdirSync(dir, { recursive: true });
  for (const t of [dropped, kept, fresh]) fs.writeFileSync(file(t), 'jpeg');
  observations.items.push({ id: 'o_cleanup', t: kept, camId: 'c_cleanup', siteId: site, frame: `c_cleanup/${kept}.jpg`, objects: [], rules: [], tags: [] });
  cleanup();
  assert.deepEqual([dropped, kept, fresh].map(t => fs.existsSync(file(t))), [false, true, true], 'the dropped one goes; the one with its observation and the one just saved stay');
  const looked = observations.items.filter(o => o.camId !== 'c_cleanup');
  assert.ok(looked.length && looked.every(o => fs.existsSync(path.join(FRAMES_DIR, o.frame))), 'every frame an observation of the test cameras points to stays');
});

test('a POS exception gets the camera of its register one look at once, with the transaction in the prompt; a sale gets none', async () => {
  // A camera on motion that sees register 2, watched by a rule about the cash, with a still picture: idle.
  const till = (await admin.post('/api/cameras' + q(), { name: 'Till', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/till.jpg`, ai: { intervalSec: INTERVAL, detect: { mode: 'motion' } } })).data;
  assert.ok(till.id, JSON.stringify(till));
  const rule = (await admin.post('/api/rules' + q(), { name: 'Till cash', prompt: 'Cash is taken from the register drawer without a sale.', cameraIds: [till.id] })).data;
  assert.ok(rule.id, JSON.stringify(rule));
  const saved = await admin.put('/api/settings' + q(), { pos: { enabled: true, registers: [{ name: '2', camId: till.id }] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const send = async body => (await fetch(BASE + '/api/pos/transactions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + saved.data.posToken }, body: JSON.stringify(body) })).json();
  const state = async () => (await status()).ai.cameras[till.id];
  for (let i = 0; i < 100 && !(await state())?.lastFrameAt; i++) await sleep(200);
  assert.ok((await state())?.lastFrameAt, 'its AI stream sends frames');
  await sleep(3000);
  // A sale is no reason for a look.
  const idle = callsOf('Till');
  assert.equal((await send({ id: 'S-1', register: '2', type: 'sale', amount: 4.25, payment: 'cash' })).taken, 1);
  await sleep(INTERVAL * 1000);
  assert.equal(callsOf('Till') - idle, 0, 'a sale asks for no look');
  // A no sale: one look at once, the transaction its reason, the register's transactions in the prompt.
  const from = Date.now();
  assert.equal((await send({ id: 'S-2', register: '2', type: 'no sale', cashier: 'Sam' })).taken, 1);
  for (let i = 0; i < 90 && !callsOf('Till', from); i++) await sleep(100);
  const look = calls.find(c => c.cam === 'Till' && c.t >= from);
  assert.ok(look && look.t - from < 3000 + VIDEO_MS, `looked at within seconds (${look ? look.t - from : 'none in 5 000'} ms after the transaction)`);
  assert.match(look.text, /Why you are looking now: the store's POS system just recorded: No sale \(drawer opened without a sale\) at register 2, cashier Sam, at /);
  assert.match(look.text, /POS system \(cash register records; facts, not guesses\) for register 2 .*Sale \$4\.25 cash; .*No sale .*never evidence by itself/);
  // Then nothing more while the picture is still, and the same transaction sent again is no new reason.
  assert.equal((await send({ id: 'S-2', register: '2', type: 'no sale', cashier: 'Sam' })).duplicates, 1);
  await sleep(INTERVAL * 2000);
  assert.equal(callsOf('Till', from), 1, 'one look for the exception');
  assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { enabled: false })).status, 200);
  assert.equal((await admin.put('/api/settings' + q(), { pos: { enabled: false } })).status, 200);
});

test('a rule\'s match below its minimum confidence raises no alert and no check; a sure one alerts; the funnel counts both', async () => {
  assert.equal((await admin.put('/api/settings' + q(), { clips: { enabled: false } })).status, 200); // no clips are recorded for its alerts
  const shelf = (await admin.post('/api/cameras' + q(), { name: 'Shelf', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/shelf.jpg`, ai: { intervalSec: INTERVAL, detect: { mode: 'motion' } } })).data;
  const rule = (await admin.post('/api/rules' + q(), { name: 'Shelf theft', prompt: 'A shopper conceals merchandise in a pocket or bag.', minConfidence: 0.65, cameraIds: [shelf.id] })).data;
  assert.ok(rule.id, JSON.stringify(rule));
  const look = async confidence => { ANSWERS.Shelf = { matched: true, confidence }; await sleep(5200); someone(shelf.id); const r = await admin.post(`/api/cameras/${shelf.id}/analyze` + q()); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.alerts.filter(a => a.ruleId === rule.id); };
  // Below the rule's 0.65 nothing is raised: no alert, and no quiet check either (owner, 2026-12-20).
  assert.deepEqual(await look(0.45), [], 'below the minimum: nothing');
  assert.deepEqual(await look(0.64), [], 'just below the minimum: nothing');
  // At the minimum: an alert; then the alert's cooldown holds the next one back.
  const [sure] = await look(0.65);
  assert.ok(sure && !sure.check && sure.severity === 'warning', JSON.stringify(sure));
  assert.deepEqual(await look(0.9), [], 'in the alert\'s cooldown');
  const listed = (await admin.get('/api/alerts' + q() + '&ruleId=check')).data;
  assert.deepEqual((listed.items || listed).filter(a => a.ruleId === rule.id), [], 'no check of the rule');
  // Reports: the funnel's row for the rule on the camera counts the matches, and the one alert.
  const rep = (await admin.get('/api/reports' + q() + '&days=1')).data;
  assert.equal(rep.byRule.find(r => r.name === 'Shelf theft')?.alerts, 1);
  const f = rep.funnel.find(x => x.ruleId === rule.id && x.camId === shelf.id);
  assert.ok(f, JSON.stringify(rep.funnel));
  assert.ok(f.looks >= 4 && f.matched >= 4, JSON.stringify(f));
  assert.deepEqual([f.alerts, f.checks || 0, f.cooled], [1, 0, 1], JSON.stringify(f));
  delete ANSWERS.Shelf;
  assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { enabled: false })).status, 200);
});

test('a sure match of a rule about people is a quiet check when the person detector finds no person in the frame', async () => {
  const shelf = (await admin.get('/api/cameras' + q())).data.find(c => c.name === 'Shelf');
  const built = (await admin.get('/api/rules' + q())).data.find(r => r.key === 'intrusion');
  const rule = (await admin.put(`/api/rules/${built.id}` + q(), { enabled: true, cameraIds: [shelf.id], schedule: { mode: 'always', start: '22:00', end: '06:00' } })).data;
  assert.ok(rule.enabled && rule.cameraIds.includes(shelf.id), JSON.stringify(rule));
  ANSWERS.Shelf = { matched: true, confidence: 0.9 };
  const look = async () => { await sleep(5200); const r = await admin.post(`/api/cameras/${shelf.id}/analyze` + q()); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.alerts.filter(a => a.ruleId === rule.id); };
  try {
    // The AI is sure of a person, the detector finds none: a check, quiet, that says why.
    detector.someone = false;
    const [check] = await look();
    assert.ok(check, 'a check');
    assert.deepEqual([check.check, check.unseen, check.severity, check.notify.browser], [true, true, 'info', false]);
    assert.match(check.log[0].msg, /person detector found no person/);
    // The detector finds the person too: the alert, which the check does not hold back.
    detector.someone = true;
    const [sure] = await look();
    assert.ok(sure && !sure.check && !sure.unseen && sure.severity === 'warning', JSON.stringify(sure));
    // Two days: the one-day report the test before asked for is kept 30 s.
    const f = (await admin.get('/api/reports' + q() + '&days=2')).data.funnel.find(x => x.ruleId === rule.id && x.camId === shelf.id);
    assert.deepEqual([f?.matched, f?.unseen, f?.checks, f?.alerts], [2, 1, 1, 1], String(JSON.stringify(f)));
  } finally {
    detector.someone = true; delete ANSWERS.Shelf;
    assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { enabled: false, cameraIds: [] })).status, 200);
  }
});

test('a rule bound to its marked zones: a match whose evidence is all outside them is no alert, one partly inside is', async () => {
  const { touches } = await import('../server/zones.js'), left = [[0, 0], [0.3, 0], [0.3, 1], [0, 1]];
  assert.deepEqual([touches([0.6, 0.3, 0.2, 0.5], left), touches([0.2, 0.3, 0.2, 0.5], left), touches([0, 0, 1, 1], [[0.4, 0.4], [0.5, 0.4], [0.5, 0.5]])], [false, true, true]);
  const shelf = (await admin.get('/api/cameras' + q())).data.find(c => c.name === 'Shelf');
  const rule = (await admin.post('/api/rules' + q(), { name: 'Left shelf theft', prompt: 'A shopper conceals merchandise from the left shelf.', minConfidence: 0.65, cameraIds: [shelf.id], zones: { [shelf.id]: [left] } })).data;
  assert.deepEqual(rule.zones?.[shelf.id], [left], JSON.stringify(rule));
  for (let i = 0; i < 50 && (await admin.get('/api/rules' + q())).data.find(r => r.id === rule.id).actions?.pending; i++) await sleep(100);
  assert.equal((await admin.get('/api/rules' + q())).data.find(r => r.id === rule.id).actions?.zones, 'only', 'the reading: only inside its zones');
  ANSWERS.Shelf = { matched: true, confidence: 0.9 };
  const look = async box => { OBJECTS.Shelf = [{ label: 'person', box, attributes: 'red jacket', rules: ['R1'] }]; await sleep(5200); someone(shelf.id); const r = await admin.post(`/api/cameras/${shelf.id}/analyze` + q()); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  try {
    // The person the AI ties to the rule stands right of the zone: no match, no alert, no mark of the rule's.
    const out = await look([0.6, 0.3, 0.2, 0.5]);
    assert.match(calls.findLast(c => c.cam === 'Shelf').text, /This rule watches only this zone on this camera/);
    assert.deepEqual(out.alerts.filter(a => a.ruleId === rule.id), [], 'no alert from outside the zone');
    assert.deepEqual(out.observation.rules.find(x => x.id === rule.id), { id: rule.id, matched: false, confidence: 0.9, outside: true });
    assert.deepEqual(out.observation.objects[0].rules, []);
    // Partly inside: the rule's alert, with its mark.
    const within = await look([0.2, 0.3, 0.2, 0.5]);
    assert.equal(within.alerts.filter(a => a.ruleId === rule.id).length, 1, JSON.stringify(within.alerts));
    assert.deepEqual(within.observation.objects[0].rules, [rule.id]);
    const f = (await admin.get('/api/reports' + q() + '&days=3')).data.funnel.find(x => x.ruleId === rule.id && x.camId === shelf.id);
    assert.deepEqual([f?.matched, f?.outside, f?.alerts], [2, 1, 1], String(JSON.stringify(f)));
  } finally {
    delete ANSWERS.Shelf; delete OBJECTS.Shelf;
    assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { enabled: false })).status, 200);
  }
});

test('a rule about people held to its zones: with the only person outside them a match is no alert, whatever the model boxed; words that say so hold a rule to its zones', async () => {
  const { zonesOnly } = await import('../server/analyzer.js');
  assert.deepEqual([
    'At marked zone, Monitor any person in a restricted or closed area. Never detect Human outside the marked Zone.',
    'Ignore everything outside the zone.', 'Watch only inside the marked area.', 'People outside the zone do not count.', "Don't alert for anyone beyond the drawn area.",
    'A person leaves the zone with an item.', 'Alert when someone is outside the marked area after closing.', 'Zone 1 is the register.', 'A person is in a restricted area.'
  ].map(zonesOnly), [true, true, true, true, true, false, false, false, false]);
  const shelf = (await admin.get('/api/cameras' + q())).data.find(c => c.name === 'Shelf');
  const built = (await admin.get('/api/rules' + q())).data.find(r => r.key === 'intrusion');
  // The detector's stand-in finds one person, standing at (0.4, 0.8).
  const right = [[0.7, 0], [1, 0], [1, 1], [0.7, 1]], left = [[0, 0], [0.6, 0], [0.6, 1], [0, 1]];
  const watch = zone => admin.put(`/api/rules/${built.id}` + q(), { enabled: true, cooldownSec: 0, cameraIds: [shelf.id], schedule: { mode: 'always', start: '22:00', end: '06:00' }, zones: { [shelf.id]: [zone] } });
  const look = async () => { await sleep(5200); const r = await admin.post(`/api/cameras/${shelf.id}/analyze` + q()); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  ANSWERS.Shelf = { matched: true, confidence: 0.9 }; OBJECTS.Shelf = [];
  try {
    // The model is sure and boxed nobody; the one person in the picture stands outside the rule's zone.
    assert.equal((await watch(right)).status, 200);
    const out = await look();
    assert.deepEqual(out.alerts.filter(a => a.ruleId === built.id), [], 'no alert, and no check, for someone outside the zone');
    assert.deepEqual(out.observation.rules.find(x => x.id === built.id), { id: built.id, matched: false, confidence: 0.9, outside: true });
    // The same person, the zone around where they stand: the alert.
    assert.equal((await watch(left)).status, 200);
    const [alert] = (await look()).alerts.filter(a => a.ruleId === built.id);
    assert.ok(alert && !alert.check, JSON.stringify(alert));
  } finally {
    delete ANSWERS.Shelf; delete OBJECTS.Shelf;
    assert.equal((await admin.put(`/api/rules/${built.id}` + q(), { enabled: false, cooldownSec: 180, cameraIds: [], zones: {} })).status, 200);
  }
});

test('looks on cues: a movement alone is no AI call; the server decides a count of people by itself; someone who comes in gets one look', async () => {
  const hall = (await admin.post('/api/cameras' + q(), { name: 'Hall', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/hall.jpg`, ai: { intervalSec: INTERVAL, detect: { mode: 'motion' } } })).data;
  assert.ok(hall.id, JSON.stringify(hall));
  const state = async () => (await status()).ai.cameras[hall.id];
  const built = (await admin.get('/api/rules' + q())).data.find(r => r.key === 'crowd');
  // Two people who walk, as the server's detector finds them (a place per second, there and back).
  const began = Date.now(), walkers = () => { const s = (Date.now() - began) / 1000 % 40, x = 0.1 + 0.03 * (s < 20 ? s : 40 - s); return [0.25, 0.55].map(y => ({ label: 'person', score: 0.9, box: [x, y, 0.06, 0.3] })); };
  try {
    assert.equal((await admin.put('/api/settings' + q(), { analysis: { lookMode: 'cues' } })).status, 200);
    // The crowding rule, in words that are just a count of people: the reading says the server can decide all of it.
    const crowd = (await admin.put(`/api/rules/${built.id}` + q(), { enabled: true, cameraIds: [hall.id], prompt: 'Alert when 2 or more people are in view.', schedule: { mode: 'always', start: '22:00', end: '06:00' } })).data;
    assert.equal(crowd.id, built.id, JSON.stringify(crowd));
    const read = async () => (await admin.get('/api/rules' + q())).data.find(r => r.id === crowd.id).actions;
    for (let i = 0; i < 50 && (await read())?.pending !== false && !(await read())?.local; i++) await sleep(100);
    assert.deepEqual([(await read()).local?.covers, (await read()).local?.number], ['all', 2], JSON.stringify(await read()));
    for (let i = 0; i < 100 && !(await state())?.lastFrameAt; i++) await sleep(200);
    let st = await status();
    assert.equal(st.ai.cameras[hall.id].onCues, true, 'the camera\'s looks are on cues');
    assert.equal(st.ai.agents[crowd.id]?.how, 'local', JSON.stringify(st.ai.agents[crowd.id]));
    // They walk in: the movement is an event, the server counts them and raises the rule's alert. Not one AI call.
    detector.objects = walkers; scenes.hall.moving = true;
    const alertsOf = async () => ((d => d.items || d)((await admin.get('/api/alerts' + q())).data)).filter(a => a.ruleId === crowd.id && a.camId === hall.id);
    for (let i = 0; i < 150 && !(await alertsOf()).length; i++) await sleep(200);
    const [alert, ...more] = await alertsOf();
    assert.ok(alert && !more.length, 'one alert of the rule');
    assert.deepEqual([alert.local, alert.summary, alert.confidence], [true, '2 people are in view at the same time (the rule alerts from 2).', 0.9]);
    assert.match(alert.log[0].msg, /Detected on the server by its own detectors \(no AI call\)/);
    st = await state();
    assert.ok(st.eventAt && st.unlooked === 1, `the movement is the camera's event, and began with no look (${JSON.stringify([st.eventAt, st.unlooked])})`);
    assert.equal(callsOf('Hall'), 0, 'no AI call');
    // The camera's record of it: an observation from the server's own detectors.
    const records = admin.events.filter(e => e.type === 'observation' && e.data.camId === hall.id).map(e => e.data);
    assert.ok(records.length && records.every(o => o.local && o.model === 'local' && !o.tokens), JSON.stringify(records));
    assert.ok(records.some(o => o.people === 2 && o.objects.length === 2 && o.tags.includes('person')), JSON.stringify(records.map(o => o.people)));
    const f = (await admin.get('/api/reports' + q() + '&days=1')).data.funnel.find(x => x.ruleId === crowd.id && x.camId === hall.id);
    assert.deepEqual([f?.local, f?.alerts, f?.looks], [1, 1, 0], String(JSON.stringify(f)));
    // A rule the AI judges is ticked on the camera too: it is asked once, about the person who came in, and only
    // about that rule; the movement going on gets no more looks.
    const from = Date.now();
    await watch(hall.id);
    for (let i = 0; i < 100 && !callsOf('Hall', from); i++) await sleep(100);
    const look = calls.find(c => c.cam === 'Hall' && c.t >= from);
    assert.ok(look, 'a look for the person who came in');
    assert.match(look.text, /the server's person detector saw a person come into view/);
    assert.match(look.text, /- R1 "Watch"/);
    assert.doesNotMatch(look.text, /- R2 |Crowding|2 or more people/, 'the rule the server decides is not asked of the AI');
    await sleep(INTERVAL * 2000 + 2000);
    assert.equal(callsOf('Hall', from), 1, 'two intervals and more of movement, and no further look');
    assert.equal((await status()).ai.agents[watchRule.id]?.cameras?.[hall.id]?.how, 'cues');
    // They stop and leave: the picture at rest is looked at once, and then the camera is idle.
    const stopped = Date.now(); scenes.hall.moving = false; detector.objects = () => [];
    for (let i = 0; i < 150 && (await state()).eventAt; i++) await sleep(200);
    for (let i = 0; i < 50 && !callsOf('Hall', stopped); i++) await sleep(200);
    await sleep(INTERVAL * 2000);
    assert.equal(callsOf('Hall', stopped), 1, 'the picture at rest, once');
    assert.equal((await state()).eventAt, 0);
  } finally {
    detector.objects = null; scenes.hall.moving = false;
    assert.equal((await admin.put(`/api/rules/${built.id}` + q(), { enabled: false })).status, 200);
    assert.equal((await admin.put('/api/settings' + q(), { analysis: { lookMode: 'motion' } })).status, 200);
  }
});

test('a model compared with the model in use gets the same request, raises nothing, and is never asked while it still answers', async () => {
  const nook = (await admin.post('/api/cameras' + q(), { name: 'Nook', sourceType: 'snapshot', url: `http://127.0.0.1:${AI_PORT}/nook.jpg`, ai: { intervalSec: INTERVAL, detect: { mode: 'motion' } } })).data;
  const rule = (await admin.post('/api/rules' + q(), { name: 'Nook theft', prompt: 'A shopper conceals merchandise in a pocket or bag.', minConfidence: 0.65, cameraIds: [nook.id] })).data;
  assert.ok(rule.id, JSON.stringify(rule));
  // The compare model is the site's: every camera's looks are compared, one at a time. So that this camera's look is
  // the one compared, the site's other rules are off meanwhile (and the looks they had in flight are over).
  const others = (await admin.get('/api/rules' + q())).data.filter(r => r.enabled && r.id !== rule.id);
  for (const r of others) assert.equal((await admin.put(`/api/rules/${r.id}` + q(), { enabled: false })).status, 200);
  await sleep(1500 + 2 * VIDEO_MS); // a look in flight makes its video first
  try {
    const set = await admin.put('/api/settings' + q(), { analysis: { shadowModel: ` ${COMPARE.model} ` } });
    assert.equal(set.data.settings?.analysis?.shadowModel ?? set.data.analysis?.shadowModel, COMPARE.model, JSON.stringify(set.data).slice(0, 300));
    // The model in use sees nothing; the compared one is sure of a match, and takes 14 s to say so: longer than the
    // second look takes to come (5 s after the first, and the time its video takes).
    Object.assign(COMPARE, { ms: 14000, answer: { matched: true, confidence: 0.95 } });
    const from = Date.now(), look = async () => { await sleep(5200); const r = await admin.post(`/api/cameras/${nook.id}/analyze` + q()); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
    assert.deepEqual((await look()).alerts, [], 'the model in use matched nothing');
    assert.deepEqual((await look()).alerts, [], 'a second look, while the compared model still answers the first');
    const rows = async () => (await admin.get('/api/ai/shadow' + q())).data;
    for (let i = 0; i < 100 && !(await rows()).rows.length; i++) await sleep(200);
    const rep = await rows(), [row] = rep.rows;
    assert.equal(rep.rows.length, 1, 'one look compared: the second came while the model was busy');
    assert.deepEqual([row.camId, row.other, row.agree, row.rules[0].id, row.rules[0].a, row.rules[0].b], [nook.id, COMPARE.model, false, rule.id, [false, 0], [true, 0.95]], JSON.stringify(row));
    assert.ok(row.otherMs >= 13500 && row.ms < 5000, JSON.stringify(row));
    assert.deepEqual([rep.model, rep.looks, rep.failed, rep.agreed], [COMPARE.model, 1, 0, 0]);
    // The same request: the model it names apart, the compared call's prompt and picture are the real call's.
    const mine = calls.filter(c => c.cam === 'Nook' && c.t >= from), real = mine.find(c => !c.compare), shadow = mine.filter(c => c.compare);
    assert.equal(shadow.length, 1);
    assert.deepEqual([shadow[0].model, shadow[0].text, shadow[0].image], [COMPARE.model, real.text, real.image]);
    // Its sure match raised nothing.
    const listedAlerts = (await admin.get('/api/alerts' + q())).data;
    assert.deepEqual((listedAlerts.items || listedAlerts).filter(a => a.ruleId === rule.id), []);
  } finally {
    Object.assign(COMPARE, { ms: 400, answer: null });
    assert.equal((await admin.put('/api/settings' + q(), { analysis: { shadowModel: '' } })).status, 200);
    assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { enabled: false })).status, 200);
    for (const r of others) assert.equal((await admin.put(`/api/rules/${r.id}` + q(), { enabled: true })).status, 200);
  }
});

test('a theft match needs an item seen being taken: by the AI and the item tracker an alert, by one of them a quiet check, by neither nothing', async () => {
  const nook = (await admin.get('/api/cameras' + q())).data.find(c => c.name === 'Nook');
  const rule = (await admin.post('/api/rules' + q(), { name: 'Nook taking', prompt: 'A shopper conceals merchandise in a pocket or bag.', minConfidence: 0.65, cooldownSec: 0, cameraIds: [nook.id] })).data;
  assert.ok(rule.id, JSON.stringify(rule));
  const look = async (taken, item) => { ANSWERS.Nook = { matched: true, confidence: 0.9, taken }; await sleep(5200); someone(nook.id, item); const r = await admin.post(`/api/cameras/${nook.id}/analyze` + q()); assert.equal(r.status, 200, JSON.stringify(r.data)); return { alerts: r.data.alerts.filter(a => a.ruleId === rule.id), said: r.data.observation.rules.find(x => x.id === rule.id) }; };
  try {
    const none = await look(false, false);
    assert.match(calls.findLast(c => c.cam === 'Nook').text, /For this rule also answer "taken", before "matched"/);
    assert.deepEqual([none.alerts, none.said], [[], { id: rule.id, matched: false, confidence: 0.9, untaken: true }], 'neither saw one: no match, no alert');
    const [check] = (await look(true, false)).alerts;
    assert.deepEqual([check?.check, check?.unseen, check?.severity, check?.notify.browser], [true, 'item', 'info', false], 'the AI alone: a quiet check');
    assert.match(check.log[0].msg, /to check \(the AI or the server's item tracker did not see an item being taken from a shelf\)/);
    assert.equal((await look(true, false)).alerts.length, 1, 'a theft rule\'s checks have no limit but its cooldown (0 s here)');
    assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { cooldownSec: 300 })).status, 200);
    assert.deepEqual((await look(true, false)).alerts, [], 'in the cooldown after its last check');
    const [sure] = (await look(true, true)).alerts; // (a check holds back no alert)
    assert.ok(sure && !sure.check && !sure.unseen && sure.severity === 'warning', JSON.stringify(sure));
    const f = (await admin.get('/api/reports' + q() + '&days=4')).data.funnel.find(x => x.ruleId === rule.id && x.camId === nook.id);
    assert.deepEqual([f?.matched, f?.untaken, f?.unseen, f?.checks, f?.alerts], [5, 1, 3, 2, 1], String(JSON.stringify(f)));
  } finally {
    delete ANSWERS.Nook;
    assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { enabled: false })).status, 200);
  }
});

test('every look goes to the AI as one picture and a video of the moments around it; a model that takes no video is not asked, and the site says why', async () => {
  // A test-pattern camera, in a rule about theft (its video is cut around the people, and it asks inHandAfter).
  const [front] = cams;
  const rule = (await admin.post('/api/rules' + q(), { name: 'Front theft', prompt: 'A shopper conceals merchandise in a pocket or bag.', minConfidence: 0.65, cameraIds: [front.id] })).data;
  assert.ok(rule.id, JSON.stringify(rule));
  const analyze = async () => { await sleep(5200); const from = Date.now(), r = await admin.post(`/api/cameras/${front.id}/analyze` + q()); return { r, sent: calls.filter(c => c.cam === 'Front' && c.t >= from) }; };
  const relist = async models => { LISTED.splice(0, LISTED.length, ...models); assert.equal((await admin.get('/api/openrouter/models' + q() + '&refresh=1')).status, 200); };
  const all = [...LISTED];
  try {
    const seen = await analyze();
    assert.equal(seen.r.status, 200, JSON.stringify(seen.r.data));
    assert.ok(seen.sent.length && seen.sent.every(c => c.video), 'every call of the camera carried a video');
    const call = seen.sent.at(-1);
    assert.equal(call.video.subarray(4, 8).toString(), 'ftyp', 'an MP4');
    assert.equal(call.images, 1, 'one picture: the look\'s frame');
    assert.match(call.text, /With the first picture comes a short video of this camera in slow motion: 15 moments/);
    assert.match(call.text, /"inHandAfter", before "matched": .* in the video's last seconds, after the first picture's moment/);
    assert.match(call.text, /Evidence is only what this frame and the video show/);
    assert.doesNotMatch(call.text, /motion strip|picture is the track/);
    const made = (await status()).ai.cameras[front.id].video;
    assert.ok(made?.made >= 1 && made.held + made.frames === made.made, JSON.stringify(made));
    // A provider that refuses the video: the look fails with the provider's words; nothing is asked without it.
    REFUSE.video = true;
    const refused = await analyze();
    assert.equal(refused.r.status, 502, JSON.stringify(refused.r.data).slice(0, 300));
    assert.match(refused.r.data.error, /does not support video input/);
    assert.ok(refused.sent.length && refused.sent.every(c => c.video), 'no call without the video');
    // No call of the camera was answered for over five seconds: this look's video begins where the last answered
    // look's ended (15 s back at most), not 3.3 s before its frame, and the prompt says how far apart its moments are.
    assert.ok(refused.sent.some(c => /15 moments, (0\.[4-9]|1(\.\d)?) s apart/.test(c.text) && /It begins where the video of the last look at this camera ended|Its first 13 seconds are the 15 s before/.test(c.text)), `the video reaches back to the last look's: ${refused.sent.map(c => c.text.match(/15 moments, [\d.]+ s apart/)?.[0]).join('; ')}`);
    REFUSE.video = false;
    // The site's model no longer listed as one that takes video: no look and no call, and the site's AI says why.
    await relist(all.map(m => listed(m.id, m.id !== 'test/vision')));
    const none = await analyze();
    assert.notEqual(none.r.status, 200, JSON.stringify(none.r.data).slice(0, 300));
    assert.equal(none.sent.length, 0, 'no call to a model that takes no video');
    const off = (await status()).ai;
    assert.equal(off.hasKey, false);
    assert.match(off.missing, /the default vision model test\/vision takes no video: every look sends the AI a video clip, so pick a model marked "video"/);
    // Listed with video again: the camera is looked at again.
    await relist(all);
    assert.equal((await status()).ai.missing, '');
    await sleep(6000); // the camera's worker is back (reconcile runs every 5 s) and has pictures again
    const back = await analyze();
    assert.equal(back.r.status, 200, JSON.stringify(back.r.data).slice(0, 300));
    assert.ok(back.sent.at(-1)?.video, 'with its video');
  } finally {
    REFUSE.video = false;
    await relist(all);
    assert.equal((await admin.put(`/api/rules/${rule.id}` + q(), { enabled: false })).status, 200);
  }
});

test('no call goes to a model that is not running: a model whose call got no answer gets one call at a time until one is answered', async () => {
  const { chat } = await import('../server/openrouter.js');
  const ask = (model, cam, n) => chat({ siteId: site, model, messages: [{ role: 'user', content: `Camera: "${cam}" call ${n}` }] });
  const sent = cam => calls.filter(c => c.cam === cam).length, notSent = e => e.code === 'NOT_RUNNING' && /not running/.test(e.message);
  try {
    // A call that gets no answer (503: its server cannot answer now) leaves its model quiet: the next call goes to it
    // alone, and one made meanwhile is not sent. Once that one is answered, calls go to it again as they come.
    failing.Quiet = { left: 1, afterMs: 50, status: 503 };
    await assert.rejects(ask('test/quiet', 'Quiet', 1), /down/);
    const probe = ask('test/quiet', 'Quiet', 2);
    await assert.rejects(ask('test/quiet', 'Quiet', 3), notSent);
    assert.match((await probe).text, /description/);
    assert.equal(sent('Quiet'), 2, 'the call without an answer and the one call after it');
    const both = await Promise.all([ask('test/quiet', 'Quiet', 4), ask('test/quiet', 'Quiet', 5)]);
    assert.ok(both.every(r => r.text));
    assert.equal(sent('Quiet'), 4);
  } finally { delete failing.Quiet; }
});

test('the site\'s AI not set up: the cameras of an active rule are still read for the camera health service, with no AI worker and no AI call', async () => {
  const health = async () => (await admin.get('/api/admin/system')).data.cameraHealth;
  const ruled = (await admin.get('/api/cameras' + q())).data.filter(c => watchRule.cameraIds.includes(c.id) && c.enabled !== false).map(c => c.id);
  assert.ok(cams.every(c => ruled.includes(c.id)), JSON.stringify(ruled));
  let ids = (await health()).map(c => c.camId);
  assert.deepEqual([ruled.filter(id => !ids.includes(id)), ids.includes(spare.id)], [[], false], 'every camera the AI watches is watched for its health; the one in no rule is not');
  try {
    // The site's key taken away: its AI cannot be called, so none of its cameras has an AI worker.
    assert.equal((await admin.put('/api/settings' + q(), { openrouter: { apiKey: '' } })).status, 200);
    let st;
    for (let i = 0; i < 60 && (st = await status()).ai.engine.workers > 0; i++) await sleep(200);
    assert.equal(st.ai.engine.workers, 0, 'no AI worker');
    await sleep(1500);
    const n = calls.length, from = Date.now();
    await sleep(INTERVAL * 1000 + 1000);
    assert.equal(calls.length, n, 'no AI call');
    const list = await health();
    st = await status();
    ids = list.map(c => c.camId);
    assert.deepEqual([ruled.filter(id => !ids.includes(id)), ids.includes(spare.id)], [[], false], 'still watched, each of them, and still not the one in no rule');
    for (const c of cams) {
      assert.ok(list.find(x => x.camId === c.id).lastAt >= from, `${c.name}: its frames still come to the camera health service`);
      assert.equal(st.pipelines.filter(p => p.key === `${c.id}:ai`).length, 1, `${c.name}: its AI stream, read for that alone`);
    }
    assert.ok(!st.pipelines.some(p => p.key === `${spare.id}:ai`), 'no stream opened for the camera in no rule');
  } finally {
    assert.equal((await admin.put('/api/settings' + q(), { openrouter: { apiKey: 'test-key', model: 'test/vision' } })).status, 200);
  }
});
