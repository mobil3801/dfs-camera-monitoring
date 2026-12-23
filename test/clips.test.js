// Alert clips from the camera's own compressed video, end to end: the real server on a spare port with an empty data
// folder, cameras that read a local RTSP server (go2rtc with a test picture, H.264), and a stand-in for the AI
// provider whose every look matches the alert rule. Shows that an RTSP camera's AI and its clips share one
// connection and one ffmpeg, that nothing else runs for the pre-roll, and that the clip of an alert starts before
// the alert, has the length asked for and plays. The cut itself (clips.js tsItems, tsCut) is tested on video made
// here. The RTSP part needs go2rtc (bin/, GO2RTC_BIN or the PATH) and is skipped without it. Run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-clips-test-'));
const PORT = 24000 + Math.floor(Math.random() * 2000), AI_PORT = PORT + 1;
Object.assign(process.env, { DATA_DIR: DATA, PORT: String(PORT), HOST: '127.0.0.1', OPENROUTER_BASE_URL: `http://127.0.0.1:${AI_PORT}` });
delete process.env.APP_PASSWORD;
const BASE = `http://127.0.0.1:${PORT}`, PW = 'Correct-Horse-9';
const realLog = console.log, realWarn = console.warn; console.log = () => {}; console.warn = () => {};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROOT = path.resolve(import.meta.dirname, '..');
let FFMPEG, tsItems, tsCut, grabOnce, stripVideo, onceCost, clipPlan, clipBefore, clipMarks, decode;

// ---------- the AI provider's stand-in: once matching is on, every look matches rule R1 ----------
let matching = false;
const ai = http.createServer((req, res) => {
  // Its model list: the one model of these tests, which takes video (a look goes only to a model that does).
  if (req.url.startsWith('/models')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test/vision', name: 'test/vision', architecture: { input_modalities: ['text', 'image', 'video'], output_modalities: ['text'] }, pricing: {} }] }));
  req.resume();
  req.on('end', () => {
    const content = JSON.stringify({ description: 'a test picture', people: 0, vehicles: 0, objects: [], tags: ['test'], rules: matching ? [{ id: 'R1', evidence: 'the test picture is on', matched: true, confidence: 0.95, summary: 'The test picture is on.' }] : [] });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ model: 'mock', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }));
  });
});

// ---------- the cameras: a local RTSP server ----------
const EXE = process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc';
const GO2RTC = [process.env.GO2RTC_BIN, path.join(ROOT, 'bin', EXE), ...(process.env.PATH || '').split(path.delimiter).map(d => d && path.join(d, EXE))].find(p => p && fs.existsSync(p));
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer().once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
let rtsp, rtspPort;
async function startRtsp() {
  rtspPort = await freePort();
  // A keyframe every second, like a camera's stream; ffmpeg is found on the PATH given below.
  const picture = size => `exec:ffmpeg -hide_banner -loglevel error -re -f lavfi -i testsrc2=size=${size}:rate=10 -c:v libx264 -preset ultrafast -tune zerolatency -g 10 -pix_fmt yuv420p -rtsp_transport tcp -f rtsp {output}`;
  const config = path.join(DATA, 'cameras.yaml');
  fs.writeFileSync(config, JSON.stringify({ api: { listen: `127.0.0.1:${await freePort()}` }, rtsp: { listen: `127.0.0.1:${rtspPort}` }, webrtc: { listen: '' }, srtp: { listen: '' }, log: { level: 'error' },
    streams: { small: picture('640x360'), big: picture('1280x720') } }));
  rtsp = spawn(GO2RTC, ['-config', config], { windowsHide: true, stdio: 'ignore', env: { ...process.env, PATH: path.dirname(FFMPEG) + path.delimiter + process.env.PATH } });
  for (let i = 0; i < 50; i++) { // until it listens
    if (await new Promise(r => { const c = net.connect(rtspPort, '127.0.0.1', () => { c.destroy(); r(true); }).on('error', () => r(false)); })) return;
    await sleep(100);
  }
  throw new Error('The RTSP server did not start');
}

// ---------- one browser ----------
let cookie = '';
const call = async (method, url, body) => {
  const res = await fetch(BASE + url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
  return { status: res.status, data: res.headers.get('content-type')?.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
};
const get = u => call('GET', u), post = (u, b = {}) => call('POST', u, b), put = (u, b) => call('PUT', u, b);
let site;
const q = () => `?siteId=${site}`;

// ffmpeg's own words about a video: { err: what it complained of, frames: pictures decoded, seconds: its length }.
function probe(args, input) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'info', '-nostats', ...args, '-an', '-f', 'null', '-'], { windowsHide: true });
    let err = ''; p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', () => {
      const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(err), f = [...err.matchAll(/frame=\s*(\d+)/g)].at(-1);
      resolve({ err: err.split(/\r?\n/).filter(l => /error|invalid|corrupt|non-existing|no frame/i.test(l)).join('\n'), frames: f ? +f[1] : 0, seconds: d ? d[1] * 3600 + d[2] * 60 + +d[3] : 0 });
    });
    p.stdin.on('error', () => {});
    if (input) for (const c of input) p.stdin.write(c);
    p.stdin.end();
  });
}

before(async () => {
  await new Promise(r => ai.listen(AI_PORT, '127.0.0.1', r));
  await import('../server/index.js');
  ({ FFMPEG } = await import('../server/config.js'));
  ({ tsItems, tsCut, clipPlan, clipBefore, clipMarks } = await import('../server/clips.js'));
  ({ grabOnce, stripVideo, onceCost } = await import('../server/stream.js'));
  ({ decode } = await import('../server/motion.js'));
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/api/session'); break; } catch { await sleep(100); } }
  if (GO2RTC) await startRtsp();
});
after(() => { console.log = realLog; console.warn = realWarn; rtsp?.kill(); setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 300); });

test("a clip's marks go on the picture they were made on: compressed video is timed a second ahead of the AI's frames", async () => {
  const { noteLook } = await import('../server/track.js');
  const t = Date.now(), box = [0.4, 0.3, 0.2, 0.6];
  noteLook('c_marks', null, t - 8000, []); // a look that marked nothing, before the clip
  noteLook('c_marks', null, t, [{ label: 'person', box, rules: ['r1'] }]);
  const at = marks => marks.find(m => m.objects.length)?.s;
  assert.equal(at(clipMarks('c_marks', t - 5000, t + 5000)), 5, "JPEG frames: at the look's moment");
  // Held video timed from t - 6 s shows the AI's moment t - 5 s first: the look's mark is 5 s in, not 6.
  const held = clipMarks('c_marks', t - 6000, t + 4000, 1000);
  assert.equal(at(held), 5, 'compressed video: a second earlier by its own times');
  assert.deepEqual(held[0], { s: 0, objects: [] }, 'what was marked when the clip began is at its start');
});

test("the items in people's hands join a clip's marks: red, dashed out of sight, with the look's marks of the moment", async () => {
  const { noteLook, noteItems } = await import('../server/track.js');
  const t = Date.now(), person = { label: 'person', box: [0.4, 0.3, 0.2, 0.6], rules: ['r1'] }, item = { label: 'bottle · A', box: [0.45, 0.5, 0.02, 0.05] };
  noteItems('c_items', t - 500, [item]);
  noteLook('c_items', null, t, [person]); // the look's answer comes in later than the item pictures after it
  noteItems('c_items', t + 500, [item]);
  noteItems('c_items', t + 3000, [{ ...item, label: 'bottle in bag? · A', hidden: 'bag' }]);
  const marks = clipMarks('c_items', t - 1000, t + 4000), at = s => marks.find(m => m.s === s)?.objects;
  assert.deepEqual(marks.map(m => m.s), [0.5, 1, 1.5, 4], 'one timeline, in time order');
  assert.deepEqual(at(0.5), [{ label: 'bottle · A', box: item.box, item: true }]);
  assert.deepEqual(at(1).map(o => o.label), ['person', 'bottle · A'], "at the look: its marks and the item's of half a second before");
  assert.deepEqual(at(1.5).map(o => o.label), ['person', 'bottle · A']);
  assert.deepEqual(at(4), [{ label: 'bottle in bag? · A', box: item.box, item: true, dash: true }], "the look's marks no longer, 3 s after it");
});

test('compressed video is cut at a keyframe, to the seconds asked for', async () => {
  // Eight seconds of video as a camera sends it (a keyframe every second), in the pieces ffmpeg writes them, each
  // with the time it came. The middle of the picture is one gray that tells the video's own time, 25 steps brighter
  // every second (TIME), so a picture cut from it says which moment it shows.
  const pieces = [], middle = 'between(X,80,239)*between(Y,60,179)', chroma = c => `if(between(X,40,119)*between(Y,30,89),128,${c}(X,Y))`;
  const TIME = `format=yuv420p,geq=lum='if(${middle},20+T*25,lum(X,Y))':cb='${chroma('cb')}':cr='${chroma('cr')}'`;
  await new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `testsrc2=size=320x240:rate=10,${TIME}`, '-t', '8', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-pix_fmt', 'yuv420p',
      '-f', 'mpegts', '-mpegts_flags', '+pat_pmt_at_frames', '-flush_packets', '1', 'pipe:1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', d => pieces.push({ t: Date.now(), d }));
    p.on('error', reject); p.on('close', resolve);
  });
  assert.ok(pieces.length > 40, `the video came piece by piece (${pieces.length})`);
  const t0 = pieces[0].t, len = pieces.at(-1).t - t0;
  assert.ok(len > 6500 && len < 9500, `eight seconds of video in real time (${len} ms)`);
  // Through the buffer's chunker, in pieces that do not end on a packet; then a second run of the stream (ffmpeg
  // started anew), a minute later.
  let clock = 0; const items = [], feed = tsItems(it => items.push(it), () => clock);
  const run = shift => { let first = true; for (const { t, d } of pieces) for (let i = 0; i < d.length; i += 1000) { clock = t + shift; feed(d.subarray(i, i + 1000), first); first = false; } };
  run(0); const firstRun = items.length; run(60000);
  assert.ok(items.every(it => it.data.length % 188 === 0 && it.data[0] === 0x47), 'whole packets only');
  assert.equal(items.filter(it => it.first).length, 2);
  const keys = items.slice(0, firstRun).filter(it => it.key >= 0);
  assert.ok(keys.length >= 7 && keys.length <= 9, `a keyframe a second was found (${keys.length})`);

  const from = t0 + 3300, to = from + 3000, cut = tsCut(items, from, to);
  assert.ok(cut, 'the cut has video');
  assert.equal(cut.t0, from); assert.equal(cut.t1, to);
  assert.ok(cut.ss >= 0 && cut.ss <= 1.3, `it starts at the keyframe before, at most a second earlier (${cut.ss} s)`);
  assert.ok(cut.gap < 1000, `no hole (${cut.gap} ms)`);
  const pid = b => (b[1] & 0x1f) << 8 | b[2];
  assert.equal(pid(cut.chunks[0]), 0, 'the tables come first');
  assert.ok(cut.chunks[2][5] & 0x40, 'then the keyframe');
  // ffmpeg decodes it from the first picture, without a complaint, and the seconds asked for are 30 pictures.
  const all = await probe(['-f', 'mpegts', '-i', 'pipe:0'], cut.chunks);
  assert.equal(all.err, '');
  const part = await probe(['-f', 'mpegts', '-i', 'pipe:0', '-ss', cut.ss.toFixed(3), '-t', '3'], cut.chunks);
  assert.ok(part.frames >= 27 && part.frames <= 32, `three seconds at 10 pictures a second (${part.frames})`);

  // One picture of it, a part of the frame enlarged (the plate close-up): decoded from memory, as a JPEG.
  const shot = await grabOnce({ type: 'ts', chunks: cut.chunks, ss: cut.ss }, { width: 320, region: [0.25, 0.25, 0.5, 0.5] });
  assert.ok(shot.jpeg.length > 500 && shot.jpeg[0] === 0xff && shot.jpeg[1] === 0xd8, 'a JPEG of the moment asked for');
  assert.equal(shot.info?.width, 320, "read from the video's own 320 px");
  // A strip (the moments of a look's video): six moments of three seconds of it, the same part, each 160 px wide
  // (120 px high), tiled three by two in one JPEG with nothing between them.
  const STRIP = { frames: 6, seconds: 3, cols: 3 };
  const strip = await grabOnce({ type: 'ts', chunks: cut.chunks, ss: cut.ss }, { width: 160, region: [0.25, 0.25, 0.5, 0.5], strip: STRIP });
  assert.ok(strip.jpeg[0] === 0xff && strip.jpeg[1] === 0xd8, 'the strip is a JPEG');
  // Its size, from the JPEG's frame header (SOF0/SOF2: height, then width): three 160 px pictures, two rows.
  const sizeOf = jpeg => {
    for (let i = 2; i < jpeg.length - 9; i += 2 + jpeg.readUInt16BE(i + 2)) { const m = jpeg[i + 1]; if (m === 0xc0 || m === 0xc2) return [jpeg.readUInt16BE(i + 7), jpeg.readUInt16BE(i + 5)]; }
    return [0, 0];
  };
  let [w, h] = sizeOf(strip.jpeg);
  assert.deepEqual([w, h], [480, 240], 'three pictures side by side, two rows');
  // Its six pictures are the six moments asked for: the video's time at the cut's start (3.3 s in, as the pieces
  // came), then half a second apart, each read from the gray of its picture's middle. (ffmpeg's own -ss cuts after
  // the tiling: it sent the strip that began 3 s after the keyframe, two late moments and four white pictures.)
  const img = decode(strip.jpeg), tw = img.width / 3, th = img.height / 2;
  const moments = Array.from({ length: 6 }, (_, k) => {
    const x = Math.round((k % 3) * tw + tw / 2), y = Math.round(Math.floor(k / 3) * th + th / 2);
    return (img.data[(y * img.width + x) * 4 + 1] * 219 / 255 + 16 - 20) / 25; // full-range JPEG gray -> the video's luma -> its seconds
  });
  const said = moments.map(m => m.toFixed(2)).join(', ');
  assert.ok(Math.abs(moments[0] - 3.3) < 0.45, `the strip begins at the moment asked for (${said})`);
  for (let k = 1; k < 6; k++) assert.ok(Math.abs(moments[k] - moments[k - 1] - 0.5) < 0.16, `each picture half a second after the one before (${said})`);
  // The same strip of pictures the server already has (the AI's own frames, when it holds no video): each one moment.
  const frames = await grabOnce({ type: 'jpegs', jpegs: Array(6).fill(shot.jpeg) }, { width: 160, region: [0.25, 0.25, 0.5, 0.5], strip: STRIP });
  [w, h] = sizeOf(frames.jpeg);
  assert.deepEqual([w, h], [480, 240], 'six pictures, three by two');
  // The look's video: the strip's six moments as an MP4 in which each lasts one second, so a reader that takes one
  // picture a second gets each moment once, in order.
  const cost = onceCost();
  const mp4 = await stripVideo(strip.jpeg, STRIP);
  assert.equal(mp4.subarray(4, 8).toString(), 'ftyp', 'an MP4');
  // What making it used of the CPU is counted as ffmpeg itself said it, under the looks' videos (the System tab's CPU split).
  assert.ok(onceCost().video > cost.video && onceCost().moments === cost.moments && cost.moments > 0, `the video's CPU seconds are counted, apart from the strips' (${JSON.stringify(cost)} -> ${JSON.stringify(onceCost())})`);
  const whole = await probe(['-i', 'pipe:0'], [mp4]);
  assert.ok(whole.frames === 30 && Math.abs(whole.seconds - 6) < 0.3 && !whole.err, `six moments of one second each, five pictures a second (${whole.frames} pictures, ${whole.seconds} s) ${whole.err}`);
  // A video read at one picture a second: each picture's mean gray -> the video's seconds, as above.
  const readAt1 = video => new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vf', 'fps=1,scale=1:1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { windowsHide: true }), out = [];
    p.stdout.on('data', d => out.push(d)); p.on('error', reject); p.on('close', () => resolve([...Buffer.concat(out)].map(v => (v - 20) / 25)));
    p.stdin.on('error', () => {}); p.stdin.end(video);
  });
  const seen = await readAt1(mp4);
  assert.ok(seen.length === 6 || seen.length === 7, `read at one picture a second: ${seen.length} pictures (the last moment may be read twice)`);
  for (let k = 1; k < 6; k++) assert.ok(Math.abs(seen[k] - seen[k - 1] - 0.5) < 0.2, `each second of it is the next moment, half a second later (${seen.map(m => m.toFixed(2)).join(', ')})`);
  // Damaged moments (fill): the second moment shows the first again, the fifth the sixth; the others are their own.
  const filled = await readAt1(await stripVideo(strip.jpeg, { ...STRIP, fill: [[1, 0], [4, 5]] })), told = filled.map(m => m.toFixed(2)).join(', ');
  for (const [k, g] of [[0, 0], [1, 0], [2, 2], [3, 3], [4, 5], [5, 5]]) assert.ok(Math.abs(filled[k] - seen[g]) < 0.1, `second ${k + 1} of the filled video shows moment ${g + 1} (${told}; unfilled: ${seen.map(m => m.toFixed(2)).join(', ')})`);

  // The same seconds of the second run come from the second run; seconds between the runs have no video.
  const later = tsCut(items, from + 60000, to + 60000);
  assert.ok(later && later.t0 === from + 60000 && later.chunks.length === cut.chunks.length);
  assert.equal(tsCut(items, t0 + 20000, t0 + 30000), null);
  // A cut that begins before the video does starts with the video.
  const early = tsCut(items, t0 - 5000, t0 + 2000);
  assert.ok(early && early.ss === 0 && Math.abs(early.t0 - t0) < 50);

  // A reader that joins a running stream, at a byte that starts no packet: it finds the packets, and its video plays.
  const joined = [], join = tsItems(it => joined.push(it), () => clock), all8 = Buffer.concat(pieces.map(x => x.d));
  clock = t0;
  for (let i = 188 * 40 + 77; i < all8.length; i += 1500) { clock += 10; join(all8.subarray(i, i + 1500), false); }
  assert.ok(joined.length > 10 && joined[0].first && joined.every(it => it.data.length % 188 === 0 && it.data[0] === 0x47), 'whole packets from the middle of a stream');
  const mid = tsCut(joined, t0, clock);
  assert.ok(mid && mid.chunks[2][5] & 0x40, 'it starts at a keyframe');
  assert.equal((await probe(['-f', 'mpegts', '-i', 'pipe:0'], mid.chunks)).err, '');
});

test('an RTSP camera: one connection for the AI and its clips, and a clip that starts before the alert', { skip: !GO2RTC && 'go2rtc is not installed' }, async () => {
  assert.equal((await post('/api/auth/setup', { username: 'owner', email: 'owner@example.com', name: 'Owner', password: PW, confirm: PW })).status, 200);
  site = (await get('/api/bootstrap')).data.siteId;
  const url = name => `rtsp://127.0.0.1:${rtspPort}/${name}`;
  const saved = await put('/api/settings' + q(), { openrouter: { apiKey: 'test-key', model: 'test/vision' }, analysis: { defaultIntervalSec: 5, motionGate: false, plateZoom: false }, clips: { enabled: true, preSeconds: 5, clipSeconds: 15, extended: false, stream: 'sub' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  // Door: the AI reads the stream the clips are cut from. Yard: the AI reads the main stream, the clips the sub
  // stream. Pattern: no RTSP, so its clips are made of JPEG frames.
  const add = async body => { const r = await post('/api/cameras' + q(), body); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; };
  const door = await add({ name: 'Door', sourceType: 'rtsp', url: url('big'), subUrl: url('small'), ai: { intervalSec: 5, stream: 'sub' } });
  const yard = await add({ name: 'Yard', sourceType: 'rtsp', url: url('big'), subUrl: url('small'), ai: { intervalSec: 5, stream: 'main' } });
  const pattern = await add({ name: 'Pattern', sourceType: 'demo', ai: { intervalSec: 5 } });
  const cams = [door, yard, pattern];
  // The rule that has them ticked: the AI analyzes only the cameras of an enabled rule.
  const rule = await post('/api/rules' + q(), { name: 'Test picture', prompt: 'The test picture is on.', severity: 'warning', minConfidence: 0.5, cooldownSec: 600, cameraIds: cams.map(c => c.id) });
  assert.equal(rule.status, 200, JSON.stringify(rule.data));

  // The streams run and the pre-roll fills, with no browser watching and no match yet.
  const pipes = async () => (await get('/api/status' + q())).data.pipelines;
  const of = (list, cam) => list.filter(p => p.key.startsWith(cam.id + ':')).map(p => p.key.split(':')[1]).sort();
  let list;
  for (let i = 0; i < 100; i++) { list = await pipes(); if (list.length >= 5 && list.every(p => p.status === 'live')) break; await sleep(300); }
  assert.deepEqual(of(list, door), ['ai'], 'Door: the AI\'s stream alone, it carries the video for the clips');
  assert.deepEqual(of(list, yard), ['ai', 'rec'], 'Yard: the AI\'s stream, and a copy of the clips\' stream');
  assert.deepEqual(of(list, pattern), ['ai', 'sub'], 'Pattern: JPEG frames of the sub stream');
  assert.ok(list.every(p => p.status === 'live'), JSON.stringify(list.filter(p => p.status !== 'live')));
  await sleep(9000);

  // From now on every look matches the rule and raises an alert (one per camera: the rule's cooldown).
  matching = true;
  const alerts = async () => { const d = (await get('/api/alerts' + q())).data; return Array.isArray(d) ? d : d.alerts || d.items; };
  let got = [];
  for (let i = 0; i < 160; i++) { got = await alerts(); if (cams.every(c => got.some(a => a.camId === c.id && a.clip && a.clip.status !== 'recording'))) break; await sleep(500); }
  for (const cam of cams) {
    const a = got.find(x => x.camId === cam.id), log = a?.log.map(l => l.msg).join(' | ');
    assert.ok(a, `${cam.name}: an alert was raised`);
    assert.equal(a.clip.status, 'saved', `${cam.name}: ${a.clip.error || log}`);
    assert.ok(a.clip.seconds >= 14 && a.clip.seconds <= 16, `${cam.name}: the clip is ${a.clip.seconds} s of 15 (${log})`);
    assert.ok(!/starts after the moment|sent no more video|frozen/.test(log), `${cam.name}: ${log}`);
    const file = await get('/clips/' + a.clip.file);
    assert.equal(file.status, 200);
    assert.equal(file.data.subarray(4, 8).toString(), 'ftyp', 'an MP4 file');
    const tmp = path.join(DATA, `${cam.id}.mp4`); fs.writeFileSync(tmp, file.data);
    const v = await probe(['-i', tmp]);
    assert.equal(v.err, '', `${cam.name}: the clip plays`);
    assert.ok(v.seconds >= 13.5 && v.seconds <= 16.5, `${cam.name}: the video is ${v.seconds} s long`);
    // An even rate: 15 pictures a second from compressed video, the sub stream's JPEG rate (6 a second) otherwise.
    const rate = v.frames / v.seconds, want = cam === pattern ? 6 : 15;
    assert.ok(rate > want * 0.85 && rate < want * 1.15, `${cam.name}: ${rate.toFixed(1)} pictures a second, ${want} expected`);
  }
  // The looks' videos are cut from the stream the AI reads: Yard's from the main stream, whose video the server keeps
  // for them beside the clips' sub-stream (no third connection: the pipelines below are the same).
  const looks = (await get('/api/status' + q())).data.ai.cameras;
  assert.ok(looks[door.id].video.made >= 1 && looks[yard.id].video.made >= 1, JSON.stringify([looks[door.id].video, looks[yard.id].video]));
  assert.equal(looks[door.id].video.source, 'sub', 'Door: the AI and the clips read the sub-stream');
  assert.equal(looks[yard.id].video.source, 'main', 'Yard: the AI reads the main stream, and its looks\' videos are cut from it');
  // While the clips were made nothing else was started for these cameras.
  list = await pipes();
  assert.deepEqual(of(list, door), ['ai']);
  assert.deepEqual(of(list, yard), ['ai', 'rec']);
});

test('an alert clip starts where its incident began: at least "seconds before", at most 5 s before its end', () => {
  const plan = clipPlan({ clipSeconds: 20, preSeconds: 2, extended: true, extendedSeconds: 60 });
  assert.deepEqual(plan, { pre: 2000, most: 15000, len: 20000, ext: 60000, pad: 20000, back: 35000 });
  const t = 1_800_000_000_000;
  assert.equal(clipBefore({ time: t }, plan), 2000, 'no estimate (a watchlist face): the setting');
  assert.equal(clipBefore({ time: t, began: t - 1000 }, plan), 3000, 'began a second before: 2 s more lead-in');
  assert.equal(clipBefore({ time: t, began: t - 8000 }, plan), 10000, 'began 8 s before: the clip shows it from 2 s earlier');
  assert.equal(clipBefore({ time: t, began: t - 120e3 }, plan), 15000, 'in view for minutes: as early as the clip can start');
  assert.equal(clipBefore({ time: t, began: t + 5000 }, plan), 2000, 'an estimate after the frame is none');
  assert.equal(clipPlan({ clipSeconds: 15, preSeconds: 30, extended: false, extendedSeconds: 45 }).pre, 10000, 'never more than the clip allows');
});

test("the cash watch's hands, cash and state are in a clip's marks (the alert clip and the extended video are cut the same way), each at its picture's time", async () => {
  const { noteLook, noteWatch } = await import('../server/track.js');
  const cam = 'c_watch', t = Date.now(), rules = ['r_cash'];
  const hand = (x, extra = {}) => ({ hand: true, id: 'h1', label: 'hand 1', box: [x, 0.5, 0.04, 0.06], rules, ...extra });
  const state = s => ({ state: s, label: 'cash', note: s === 'idle' ? 'Idle' : 'Cash in view', rules });
  noteWatch(cam, t, [hand(0.2), state('idle')]);
  // Nothing new several times a second is one snapshot a second.
  noteWatch(cam, t + 300, [hand(0.2), state('idle')]);
  noteWatch(cam, t + 600, [hand(0.2), state('idle')]);
  noteWatch(cam, t + 1000, [hand(0.3, { pct: 90, hot: true }), { cash: true, id: 'c1', label: 'cash', note: '90%', box: [0.28, 0.47, 0.08, 0.12], rules }, state('view')]);
  // A snapshot made while the detector still worked on a picture (a look's, here) has the marks of the picture before;
  // when that picture's marks come in, it gets them: the hand does not jump back in the clip.
  noteLook(cam, null, t + 1500, [{ label: 'person', box: [0.4, 0.3, 0.2, 0.6], rules: ['r1'] }]);
  noteWatch(cam, t + 1400, [hand(0.4, { pct: 88, hot: true }), state('view')]);
  // The alert clip (4 s around the moment) and the extended video (20 s around it).
  for (const [from, to] of [[t - 1000, t + 3000], [t - 10000, t + 10000]]) {
    const marks = clipMarks(cam, from, to), s0 = (t - from) / 1000;
    assert.deepEqual(marks.map(m => Math.round((m.s - s0) * 10) / 10), [0, 1, 1.4, 1.5]);
    assert.deepEqual(marks[0].objects, [{ label: 'hand 1', box: [0.2, 0.5, 0.04, 0.06], rules, id: 'h1', hand: true }, { label: 'cash', rules, note: 'Idle', state: 'idle' }]);
    assert.deepEqual(marks[1].objects.map(o => [o.id || o.state, o.pct, o.hot, o.cash, o.note]), [['h1', 90, true, undefined, undefined], ['c1', undefined, undefined, true, '90%'], ['view', undefined, undefined, undefined, 'Cash in view']]);
    assert.deepEqual(marks.slice(2).map(m => m.objects.find(o => o.hand).box[0]), [0.4, 0.4], 'the snapshot made meanwhile has the newer picture\'s hand');
  }
});
