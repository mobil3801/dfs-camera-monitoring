// The camera health service (server/camera-health.js), on made-up frames and picture readings: a camera that sends
// nothing is offline, and well again once it does; one that repeats its picture byte for byte is frozen; a "No video"
// screen is no picture; one far slower than its usual rate is slow; a blurred picture and a turned camera are told
// against its own usual look, which a lasting new view becomes; what is told goes to the audit log once; and the
// detector, while it runs, reads a camera's picture about once a minute; and a restart keeps when a camera last sent a
// picture and what was told of it. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-camera-health-test-'));
process.env.DATA_DIR = DATA;
const { db } = await import('../server/db.js');
const { watchHealth, healthFrame, healthPicture, healthTick, forgetHealth, cameraHealth, healthWarnings, saveHealth } = await import('../server/camera-health.js');
const { useDetector } = await import('../server/detector.js');
const { EDGE_W, EDGE_H } = await import('../server/cv.js');
const { GW, GH } = await import('../server/motion.js');
after(() => setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200));

db.sites.push({ id: 's_h', name: 'Health' });
for (const id of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7']) db.cameras.push({ id, siteId: 's_h', name: `Cam ${id}`, enabled: true });
const T0 = 1_800_000_000_000;
// A camera's frame: its JPEG (n: a different one each time unless the same n is given) and its motion grid (busy: a
// picture with something in it; else one gray: a "No video" screen).
const jpeg = n => Buffer.from(`jpeg-${n}`);
const grid = (busy = true) => Uint8Array.from({ length: GW * GH }, (_, i) => (busy ? (i * 37) % 251 : 90));
const stateOf = id => cameraHealth().find(c => c.camId === id);
const kinds = id => stateOf(id)?.problems.map(p => p.kind) || [];
// Frames every `every` ms from..to (seconds), with a tick every 10 s.
function play(id, from, to, frame = s => [jpeg(s), grid()], every = 1000) {
  for (let ms = from * 1000; ms <= to * 1000; ms += every) {
    const f = frame(ms / 1000); if (f) healthFrame(id, f[0], f[1], T0 + ms);
    if (ms % 10000 === 0) healthTick(T0 + ms);
  }
}

test('a camera that sends nothing is offline after 2 minutes, and well again with its first frame: told once each', () => {
  watchHealth('h1', T0);
  for (let s = 0; s <= 110; s += 10) healthTick(T0 + s * 1000);
  assert.deepEqual(kinds('h1'), [], 'not yet');
  healthTick(T0 + 120e3);
  assert.deepEqual(kinds('h1'), ['offline']);
  assert.match(healthWarnings()[0], /^Cam h1 is offline: no picture from it since/);
  assert.match(db.audit[0].msg, /^Cam h1 is offline/);
  healthFrame('h1', jpeg(1), grid(), T0 + 125e3); healthTick(T0 + 130e3);
  assert.deepEqual(kinds('h1'), []);
  assert.match(db.audit[0].msg, /^Cam h1 is well again: offline from .* for 2 min/);
  // Offline again soon after: shown, but not told again for hours.
  const lines = db.audit.length;
  for (let s = 140; s <= 270; s += 10) healthTick(T0 + s * 1000);
  assert.deepEqual(kinds('h1'), ['offline']);
  assert.equal(db.audit.length, lines, 'no second audit line');
});

test('the same picture byte for byte for 2 minutes is frozen; a one-color screen for a minute is no picture', () => {
  play('h2', 0, 200, s => [s < 60 ? jpeg(s) : jpeg('still'), grid()]);
  assert.deepEqual(kinds('h2'), ['frozen'], 'the same from 60 s: frozen at 180 s');
  play('h2', 201, 220);
  assert.deepEqual(kinds('h2'), [], 'moving again');
  play('h3', 0, 100, s => [jpeg(s), grid(s < 30)]);
  assert.deepEqual(kinds('h3'), ['blank']);
});

test('far slower than its own usual rate is slow, once that rate is known; its usual rate is no problem', () => {
  play('h4', 0, 700); // a frame a second for over 11 minutes: its usual rate
  assert.deepEqual(kinds('h4'), []);
  play('h4', 701, 1050, s => (s % 10 === 0 ? [jpeg(s), grid()] : null)); // one every 10 s: a tenth of its usual
  assert.deepEqual(kinds('h4'), [], 'not for 5 minutes yet');
  play('h4', 1051, 1080, s => (s % 10 === 0 ? [jpeg(s), grid()] : null));
  assert.deepEqual(kinds('h4'), ['slow']);
  assert.match(stateOf('h4').problems[0].text, /has sent 0\.1\d pictures a second since/);
  // A camera that always sent one every 10 s (keyframes only) is not slow.
  play('h5', 0, 1000, s => (s % 10 === 0 ? [jpeg(s), grid()] : null));
  assert.deepEqual(kinds('h5'), []);
});

test('blurred and turned: against the camera\'s own usual look, learned first; a lasting new view becomes its usual one', () => {
  const N = EDGE_W * EDGE_H, outline = (offset = 0) => Uint8Array.from({ length: N }, (_, i) => ((i + offset) % 7 === 0 ? 1 : 0));
  const reading = (sharp, edges = outline()) => ({ sharp, light: 120, color: 60, edges, near: edges });
  let t = T0;
  const look = (n, r) => { for (let i = 0; i < n; i++) { t += 60e3; healthPicture('h6', r, t); } };
  look(29, reading(400));
  assert.equal(stateOf('h6').state, 'learning');
  look(2, reading(380));
  assert.equal(stateOf('h6').state, 'ok');
  look(5, reading(60)); // the lens fogged: 15 % of its usual sharpness
  assert.deepEqual(kinds('h6'), [], 'not for 10 minutes yet');
  look(6, reading(60));
  assert.deepEqual(kinds('h6'), ['blurred']);
  look(1, reading(390));
  assert.deepEqual(kinds('h6'), [], 'clear again');
  // Turned: another outline (none of its usual edges where they were) for 10 minutes.
  look(11, reading(390, outline(3)));
  assert.deepEqual(kinds('h6'), ['moved']);
  assert.match(stateOf('h6').problems[0].text, /only 0 % of its usual outline is where it was/);
  look(115, reading(390, outline(3)));
  assert.deepEqual(kinds('h6'), [], 'two hours: the new view is its usual one');
  assert.match(db.audit[0].msg, /changed view .* is the camera's usual view from now on/);
  // Its night look is learned apart: a picture without color starts learning that.
  healthPicture('h6', { ...reading(100), color: 2 }, t + 60e3);
  assert.deepEqual([stateOf('h6').mode, stateOf('h6').state], ['night', 'learning']);
});

test('a restart keeps when a camera last sent a picture: it is offline since then, told once, and its return is told', async () => {
  db.cameras.push({ id: 'h8', siteId: 's_h', name: 'Cam h8', enabled: true });
  play('h8', 0, 60);
  for (let s = 70; s <= 180; s += 10) healthTick(T0 + s * 1000);
  assert.deepEqual(kinds('h8'), ['offline']);
  const told = db.audit.length, since = /since (.*?) \(/.exec(db.audit[0].msg)[1];
  saveHealth();
  // The server starts anew ten minutes later (the service loaded again reads what the last run saved).
  const again = await import('../server/camera-health.js?restarted'), RESTART = T0 + 600e3;
  again.watchHealth('h8', RESTART);
  for (let s = 0; s <= 120; s += 10) again.healthTick(RESTART + s * 1000);
  const c = again.cameraHealth().find(x => x.camId === 'h8');
  assert.deepEqual(c.problems.map(p => p.kind), ['offline']);
  assert.equal(c.lastAt, T0 + 60e3, 'its last picture: the one before the restart');
  assert.match(c.problems[0].text, new RegExp(`^Cam h8 is offline: no picture from it since ${since.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(the camera`), 'since its last picture, not since the server started');
  assert.equal(db.audit.length, told, 'the same problem is not told a second time');
  again.healthFrame('h8', jpeg('back'), grid(), RESTART + 125e3); again.healthTick(RESTART + 130e3);
  assert.match(db.audit[0].msg, /^Cam h8 is well again: offline from .* for 11 min/, 'its return is told, with how long it really was down');
  // A camera with no picture on record says so.
  db.cameras.push({ id: 'h9', siteId: 's_h', name: 'Cam h9', enabled: true });
  again.watchHealth('h9', RESTART);
  for (let s = 0; s <= 120; s += 10) again.healthTick(RESTART + s * 1000);
  assert.match(again.cameraHealth().find(x => x.camId === 'h9').problems[0].text, /^Cam h9 is offline: no picture from it since the server began reading it at .* \(when its last one came is not on record; the camera/);
});

test('the detector reads a camera\'s picture about once a minute, while it runs; a camera no longer watched goes', async () => {
  for (const id of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h8']) forgetHealth(id);
  play('h7', 0, 0);
  assert.equal(stateOf('h7').state, 'ok', 'no detector running: only its frames are checked, and they are fine');
  let asked = 0;
  useDetector((frame, { health }) => { if (health) asked++; return { health: { sharp: 300, light: 100, color: 50, edges: new Uint8Array(EDGE_W * EDGE_H), near: new Uint8Array(EDGE_W * EDGE_H) } }; });
  assert.equal(stateOf('h7').state, 'learning', 'with the detector: its usual look is learned first');
  healthTick(T0 + 5000); await new Promise(r => setTimeout(r, 20));
  assert.equal(asked, 1);
  healthTick(T0 + 30e3); await new Promise(r => setTimeout(r, 20));
  assert.equal(asked, 1, 'not again within a minute');
  healthFrame('h7', jpeg('a'), grid(), T0 + 64e3); healthTick(T0 + 65e3); await new Promise(r => setTimeout(r, 20));
  assert.equal(asked, 2);
  assert.equal(stateOf('h7').learned, 1);
  forgetHealth('h7');
  assert.equal(stateOf('h7'), undefined);
});
