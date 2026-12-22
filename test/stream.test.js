// A stream that cannot be read (server/stream.js): it says 'error' with the reason, and keeps saying so while it
// tries again and when it is only connected anew (the AI's watchdog), so nothing that reads the status (the server's
// health, the pages' online counts) takes a retry for a stream that is fine. It starts fresh when the camera's
// settings changed. The camera here is an RTSP address on this machine that hangs up on every connection, so each
// try fails at once. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-stream-test-'));
const { db } = await import('../server/db.js');
const { follow, restartProfile, restartCamera, pipelineStats, cameraStatus, streamCounts, stopAll } = await import('../server/stream.js');
const { FFMPEG } = await import('../server/config.js');
const { grid, GW, GH } = await import('../server/motion.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, ok, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (ok()) return; assert.fail(`timed out waiting for ${what}`); };
const device = net.createServer(s => s.destroy());
const CAM = 'c_unreachable', KEY = `${CAM}:sub`;
const stat = () => pipelineStats().find(p => p.key === KEY);
let unfollow = () => {};
after(() => { unfollow(); stopAll(); device.close(); });

test('a stream that cannot be read stays "error" while it retries and when it is connected anew; new settings start it fresh', async () => {
  await new Promise(r => device.listen(0, '127.0.0.1', r));
  db.cameras.push({ id: CAM, name: 'Unreachable', siteId: db.sites[0]?.id, sourceType: 'rtsp', url: `rtsp://127.0.0.1:${device.address().port}/none`, enabled: true, ai: {} });
  const seen = [], said = [];
  unfollow = follow(CAM, 'sub', null, s => { seen.push(s.status); said.push(s.error); });
  assert.deepEqual(seen, ['starting'], 'before its first try has ended it is starting');
  await until('the first failure', () => seen.includes('error'));
  assert.ok(stat().error, 'with the reason');

  // Two more tries (2 s and 4 s after the failures before them): the stream never says it is starting again.
  const tries = streamCounts.restarts;
  await until('two more tries', () => streamCounts.restarts >= tries + 2);
  assert.deepEqual(seen.filter(s => s !== 'error'), ['starting'], 'no status but error since the first failure');
  assert.deepEqual([stat().status, cameraStatus(CAM).status], ['error', 'error'], 'the stream and its camera count as not delivering');

  // Connected anew with nothing changed (the AI's watchdog): the new pipeline is the same failed stream.
  const why = stat().error;
  seen.length = said.length = 0;
  restartProfile('sub', [CAM], true);
  await until('the new pipeline', () => seen.length);
  assert.deepEqual([seen[0], said[0]], ['error', why], 'still error, with what it failed with');
  await until('its first try', () => streamCounts.restarts >= tries + 3);
  assert.ok(seen.every(s => s === 'error'), 'and through its tries');

  // The camera's settings changed: what the old address failed with says nothing about the new one.
  seen.length = 0;
  restartCamera(CAM);
  await until('the pipeline of the new settings', () => seen.length);
  assert.equal(seen[0], 'starting', 'a fresh start');
});

// 192.0.2.1 is an address set aside for examples (RFC 5737): nothing is there, so a connection to it is never
// answered. Without a network to try it on (the connection fails at once), there is nothing to test.
test('a camera whose address does not answer fails as "timed out" with no ffmpeg started for it', async t => {
  const hangs = await new Promise(r => { const s = net.connect({ host: '192.0.2.1', port: 554 }); const done = v => { s.destroy(); r(v); }; s.once('connect', () => done(false)); s.once('error', () => done(false)); setTimeout(() => done(true), 1500); });
  if (!hangs) return t.skip('no network on which a connection goes unanswered');
  const id = 'c_silent', key = `${id}:sub`, of = () => pipelineStats().find(p => p.key === key);
  db.cameras.push({ id, name: 'Silent', siteId: db.sites[0]?.id, sourceType: 'rtsp', url: 'rtsp://192.0.2.1:554/none', enabled: true, ai: {} });
  let ran = false;
  const stop = follow(id, 'sub', null, () => {});
  try {
    await until('its failure', () => { ran ||= !!of()?.ffmpeg; return of()?.status === 'error'; }, 20000);
    assert.match(of().error, /^Timed out: the device is unreachable/);
    assert.equal(ran, false, 'no ffmpeg was started for it');
  } finally { stop(); }
});

// An H.265 video of a still scene (color bars) with something moving through it, a keyframe a second, whose third
// keyframe is lost: ffmpeg decodes the second after it onto plain gray.
function lostKeyframe() {
  const dir = process.env.DATA_DIR, raw = path.join(dir, 'whole.hevc'), cut = path.join(dir, 'lost.hevc'), out = path.join(dir, 'lost.ts');
  const run = a => { const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...a]); assert.equal(r.status, 0, String(r.stderr)); };
  run(['-f', 'lavfi', '-i', 'smptebars=size=640x360:rate=12:duration=5', '-f', 'lavfi', '-i', 'color=c=red:size=50x120:rate=12:duration=5', '-filter_complex', "[0][1]overlay=x='40+t*70':y=150,noise=alls=6:allf=t,format=yuv420p",
    '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'keyint=12:min-keyint=12:scenecut=0:bframes=0:open-gop=0:log-level=error', raw]);
  const b = fs.readFileSync(raw), at = [];
  for (let i = b.indexOf('000001', 0, 'hex'); i >= 0; i = b.indexOf('000001', i + 3, 'hex')) at.push(i);
  let keys = 0; // a unit's type is in the byte after its start code: 16 to 21 is a keyframe's
  fs.writeFileSync(cut, Buffer.concat(at.map((s, k) => b.subarray(s, at[k + 1])).filter(u => { const type = u[3] >> 1 & 63; return !(type >= 16 && type <= 21 && ++keys === 3); })));
  run(['-fflags', '+genpts', '-r', '12', '-i', cut, '-c', 'copy', out]);
  assert.ok(keys >= 5);
  return out;
}
const grayPart = g => g.filter(v => Math.abs(v - 130) <= 14).length / (GW * GH);
test('pictures decoded without their keyframe go to nobody; the stream stays live and goes on with the next good one', async () => {
  const id = 'c_lossy', key = `${id}:ai`, of = () => pipelineStats().find(p => p.key === key);
  db.cameras.push({ id, name: 'Lossy', siteId: db.sites[0]?.id, sourceType: 'file', url: lostKeyframe(), enabled: true, ai: {} });
  const got = [], states = [];
  const stop = follow(id, 'ai', (jpeg, gray) => got.push({ t: Date.now(), jpeg, gray }), s => states.push(s.status));
  try {
    await until('the damaged second', () => of()?.damaged >= 3);
    const before = got.length;
    await until('good pictures after it', () => got.length >= before + 3);
    assert.ok(before >= 4, `good pictures before it: ${before}`);
    for (const { jpeg, gray } of got) assert.ok(grayPart(gray) < 0.4 && grayPart(grid(jpeg)) < 0.4, `a gray picture was passed on (${grayPart(gray).toFixed(2)}, its JPEG ${grayPart(grid(jpeg)).toFixed(2)})`);
    assert.deepEqual([of().status, states.includes('error'), of().frames >= got.length + of().damaged], ['live', false, true]);
    assert.ok(streamCounts.damaged >= 3);
  } finally { stop(); }
});
