// The helper process that starts the one-off programs (server/runner.js): a program run once gives the same answer
// started here or by the helper; with the helper it is the helper that starts it (the program's parent is not this
// process); a program that takes too long is ended and said to have timed out; one that cannot be started is an
// error; when the helper ends, what it had not answered is run here and a new helper comes; and a picture ffmpeg
// makes (stream.js grabOnce) is the same through it. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-runner-test-'));
const { runOnce, startRunner, stopRunner } = await import('../server/runner.js');

const NODE = process.execPath;
const sleep = ms => new Promise(r => setTimeout(r, ms));
// A program that says who started it (stdout) and what it read (stderr: how many bytes and their SHA-256).
const ECHO = ['-e', `const h = require('crypto').createHash('sha256'); let n = 0; process.stdin.on('data', d => { n += d.length; h.update(d); }).on('end', () => { process.stderr.write(n + ' ' + h.digest('hex')); process.stdout.write(String(process.ppid)); });`];
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const parentOf = async () => Number((await runOnce(NODE, ['-e', 'process.stdout.write(String(process.ppid))'])).out);
after(() => stopRunner());

test('without the helper a program is started here: what it read, what it wrote, how it ended', async () => {
  const input = Buffer.from('held video');
  const r = await runOnce(NODE, ECHO, { input });
  assert.equal(Number(r.out), process.pid, 'this process started it');
  assert.equal(r.err, `${input.length} ${sha(input)}`);
  assert.deepEqual([r.code, r.timedOut], [0, false]);
  assert.equal((await runOnce(NODE, ['-e', 'process.exit(3)'])).code, 3);
  await assert.rejects(runOnce(path.join(os.tmpdir(), 'no-such-program-dfs'), []), /ENOENT/);
});

test('with the helper the helper starts it, and the answer is the same; megabytes go both ways whole', async () => {
  startRunner();
  const input = crypto.randomBytes(5 * 1024 * 1024);
  const r = await runOnce(NODE, ECHO, { input });
  const helperPid = Number(r.out);
  assert.notEqual(helperPid, process.pid, 'not started by this process');
  assert.equal(r.err, `${input.length} ${sha(input)}`, 'the program read every byte it was given');
  assert.ok(Buffer.isBuffer(r.out));
  assert.deepEqual([r.code, r.timedOut], [0, false]);
  const big = await runOnce(NODE, ['-e', 'process.stdout.write(Buffer.alloc(3 * 1024 * 1024, 7))']);
  assert.equal(big.out.length, 3 * 1024 * 1024); assert.ok(big.out.every(b => b === 7));
  assert.equal((await runOnce(NODE, ['-e', 'process.exit(3)'])).code, 3);
  await assert.rejects(runOnce(path.join(os.tmpdir(), 'no-such-program-dfs'), []), /ENOENT/);
  // Several at once, each answered with its own.
  const many = await Promise.all([1, 2, 3, 4, 5, 6].map(i => runOnce(NODE, ['-e', `setTimeout(() => process.stdout.write('${i}'), ${60 - i * 10})`])));
  assert.deepEqual(many.map(x => String(x.out)), ['1', '2', '3', '4', '5', '6']);
});

test('a program that takes too long is ended and said to have timed out, with what it wrote until then', async () => {
  for (const withHelper of [true, false]) {
    if (!withHelper) await stopRunner();
    const t = Date.now();
    const r = await runOnce(NODE, ['-e', `process.stdout.write('begun'); setTimeout(() => {}, 60000)`], { timeoutMs: 1500 });
    assert.equal(r.timedOut, true, `helper ${withHelper}`);
    assert.equal(String(r.out), 'begun');
    assert.ok(Date.now() - t < 6000, `answered when its time was up (${Date.now() - t} ms)`);
  }
});

test('when the helper ends, what it had not answered is run here, and a new helper comes', async () => {
  startRunner();
  const helperPid = await parentOf();
  assert.notEqual(helperPid, process.pid);
  const waiting = runOnce(NODE, ['-e', `setTimeout(() => process.stdout.write(String(process.ppid)), 1500)`]);
  await sleep(300);
  process.kill(helperPid);
  assert.equal(Number((await waiting).out), process.pid, 'run again, here');
  let next = process.pid;
  for (const end = Date.now() + 10000; Date.now() < end && (next === process.pid || next === helperPid); await sleep(200)) next = await parentOf();
  assert.ok(next !== process.pid && next !== helperPid, 'a new helper starts the programs again');
  await stopRunner();
  assert.equal(await parentOf(), process.pid, 'stopped: programs are started here');
});

test('a picture ffmpeg makes is the same through the helper (stream.js grabOnce)', async () => {
  const { grabOnce } = await import('../server/stream.js');
  const { encode, decode } = await import('../server/motion.js');
  const W = 320, H = 180, px = Buffer.alloc(W * H * 4, 255);
  for (let i = 0; i < W * H; i++) { px[i * 4] = i % W < W / 2 ? 200 : 20; px[i * 4 + 1] = 90; px[i * 4 + 2] = 40; }
  const src = { type: 'jpegs', jpegs: Array(6).fill(encode(px, W, H)) }, opts = { width: 160, strip: { frames: 6, seconds: 2.5, cols: 3 } };
  const here = await grabOnce(src, opts);
  startRunner();
  assert.notEqual(await parentOf(), process.pid);
  const there = await grabOnce(src, opts);
  assert.ok(there.jpeg.equals(here.jpeg), 'the same strip');
  const img = decode(there.jpeg);
  assert.ok(img.width >= 480 && img.height >= 180, `three pictures across, two rows (${img.width} x ${img.height})`);
  await assert.rejects(grabOnce({ type: 'jpegs', jpegs: [Buffer.from('not a picture, and long enough to be read as one by nobody at all')] }, { width: 160 }), 'no picture: an error, as before');
});
