// What the server's CPU is used for (server/cpu.js, server/metrics.js cpuByWork): the server's own threads are
// counted by the name each worker gave itself, the programs it started by the kind their starter is known by, a
// program that came and went between two readings from what its starter waited for, and nothing that is not the
// server's; the System tab's split is the average of the samples, with what the looks' ffmpegs made and what else
// ran on the machine; and a failed ffmpeg's error is not its closing lines. Read from a made-up /proc, so it runs
// on any system. Run with: npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dfs-cpu-test-'));
process.env.DATA_DIR = DATA;
const { cpuMeter } = await import('../server/cpu.js');
const { cpuByWork } = await import('../server/metrics.js');
const { explainError } = await import('../server/stream.js');
after(() => setTimeout(() => { fs.rmSync(DATA, { recursive: true, force: true }); process.exit(); }, 200));

// A /proc with these programs: { pid: { name, ppid, sec, waited, threads: { tid: [name, sec] } } }. Seconds are
// written as /proc has them: hundredths, the user's and the system's apart.
const ROOT = path.join(DATA, 'proc'), SELF = 100;
const line = (id, name, ppid, sec, waited = 0) => `${id} (${name}) S ${ppid} 1 1 0 -1 4194304 10 0 0 0 ${Math.round(sec * 60)} ${Math.round(sec * 100) - Math.round(sec * 60)} ${Math.round(waited * 100)} 0 20 0 1 0 5 0 0\n`;
function proc(all) {
  fs.rmSync(ROOT, { recursive: true, force: true });
  for (const d of ['sys', 'self']) fs.mkdirSync(path.join(ROOT, d), { recursive: true }); // not programs
  for (const [pid, p] of Object.entries(all)) {
    fs.mkdirSync(path.join(ROOT, pid, 'task'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, pid, 'stat'), line(pid, p.name, p.ppid, p.sec, p.waited));
    for (const [tid, [name, sec]] of Object.entries(p.threads || {})) {
      fs.mkdirSync(path.join(ROOT, pid, 'task', tid));
      fs.writeFileSync(path.join(ROOT, pid, 'task', tid, 'stat'), line(tid, name, p.ppid, sec));
    }
  }
}
const KINDS = new Map([[200, 'stream:ai:main'], [300, 'runs'], [400, 'relay']]);
const rest = p => (!p || p.name === 'ffmpeg' ? 'clips' : 'programs');
const byKind = rows => Object.fromEntries(rows.map(r => [r.kind, r]));

test('the CPU is counted by kind of work: the threads by their names, the programs by who started them', () => {
  const read = cpuMeter({ root: ROOT, self: SELF });
  proc({
    1: { name: 'init', ppid: 0, sec: 50 },
    500: { name: 'caddy', ppid: 1, sec: 900 },
    100: { name: 'node', ppid: 1, sec: 300, waited: 40, threads: { 100: ['node', 100], 101: ['dfs-detector', 80], 102: ['dfs-detector', 60], 103: ['dfs-faces', 30], 104: ['libuv-worker', 20], 105: ['V8 (x) Worker', 10] } },
    200: { name: 'ffmpeg', ppid: 100, sec: 70 },
    201: { name: 'ffmpeg', ppid: 100, sec: 5 },
    300: { name: 'node', ppid: 100, sec: 2, waited: 90 },
    301: { name: 'ffmpeg', ppid: 300, sec: 1 },
    400: { name: 'go2rtc', ppid: 100, sec: 8 },
    401: { name: 'sh', ppid: 100, sec: 0 }
  });
  assert.equal(read({ kinds: KINDS, rest, now: 0 }), null, 'the first reading only sets the start');

  // Ten seconds later: everything used some more; the helper's ffmpeg (301) ended, having used 2.5 s in all; a new
  // one (302) runs; a thread ended (105) and one began (106); the server itself ran a program nobody saw (3 s).
  proc({
    1: { name: 'init', ppid: 0, sec: 51 },
    500: { name: 'caddy', ppid: 1, sec: 905 },
    100: { name: 'node', ppid: 1, sec: 330, waited: 43, threads: { 100: ['node', 105], 101: ['dfs-detector', 90], 102: ['dfs-detector', 68], 103: ['dfs-faces', 32], 104: ['libuv-worker', 21], 106: ['dfs-pictures', 0.4] } },
    200: { name: 'ffmpeg', ppid: 100, sec: 73 },
    201: { name: 'ffmpeg', ppid: 100, sec: 9 },
    300: { name: 'node', ppid: 100, sec: 2.2, waited: 92.5 },
    302: { name: 'ffmpeg', ppid: 300, sec: 0.7 },
    400: { name: 'go2rtc', ppid: 100, sec: 8.5 },
    401: { name: 'sh', ppid: 100, sec: 0.1 }
  });
  const k = byKind(read({ kinds: KINDS, rest, now: 10e3 }));
  assert.deepEqual([k.main.cores, k.main.n], [0.5, 1], 'the main thread: 5 s in 10');
  assert.deepEqual([k.detector.cores, k.detector.n], [1.8, 2], 'both threads that carry the detector\'s name');
  assert.equal(k.faces.cores, 0.2);
  assert.deepEqual([k.pictures.cores, k.pictures.n], [0.04, 1], 'a thread that began since counts with all it used');
  assert.deepEqual([k.threads.cores, k.threads.names], [0.1, ['libuv-worker']], 'the unnamed rest, by its names');
  assert.equal(k['stream:ai:main'].cores, 0.3, "a camera's ffmpeg, under its use");
  assert.deepEqual([k.runs.cores, k.runs.n], [0.24, 2], 'the helper (0.2 s), its new ffmpeg (0.7 s) and the rest of the one that ended (2.5 - 1 s)');
  assert.equal(k.relay.cores, 0.05);
  assert.equal(k.clips.cores, 0.7, 'an ffmpeg the server started itself (4 s) and the program it ran unseen (3 s)');
  assert.equal(k.programs.cores, 0.01, 'another program the server started');
  assert.ok(!Object.keys(k).some(x => /init|caddy|outside/.test(x)), 'what the server did not start is not counted here');

  // A helper that ended with what it had waited for is not counted a second time from the server's own count.
  proc({
    1: { name: 'init', ppid: 0, sec: 52 },
    100: { name: 'node', ppid: 1, sec: 340, waited: 43 + 9 + 8.5 + 0.1 + 2.2 + 92.5 + 0.9, threads: { 100: ['node', 106] } },
    200: { name: 'ffmpeg', ppid: 100, sec: 73 }
  });
  const end = byKind(read({ kinds: KINDS, rest, now: 20e3 }));
  assert.equal(end.main.cores, 0.1);
  // Ended since: 201 (9 s seen), 400 (8.5), 401 (0.1), the helper (2.2 + 92.5); 0.9 s of them was not seen yet.
  assert.ok(Math.abs(end.clips.cores - 0.09) < 0.011, `only what was not read before (${end.clips.cores})`);
  assert.equal(cpuMeter({ root: path.join(DATA, 'none'), self: SELF })(), null, 'no /proc: no split');
});

test("the System tab's split: the samples' average, what the looks' ffmpegs made, and the rest of the machine", () => {
  const cores = os.cpus().length, busy = n => n / cores * 100;
  const sample = (cpu, rows, made) => ({ cpu, split: { rows: Object.entries(rows).map(([kind, c]) => ({ kind, cores: c, n: 1, ...(kind === 'threads' && { names: ['libuv-worker'] }) })), made } });
  const w = cpuByWork([
    { cpu: 50, split: null }, // a sample with no split (the first one)
    sample(busy(3), { main: 0.8, detector: 1.2, runs: 0.4 }, { video: 3, moments: 1, closeup: 0, picture: 0 }),
    sample(busy(2), { main: 0.6, detector: 0.8, runs: 0.2, threads: 0.1 }, { video: 0, moments: 2, closeup: 0, picture: 0 })
  ]);
  assert.deepEqual([w.seconds, w.cores], [20, cores]);
  const k = byKind(w.rows);
  assert.deepEqual([k.main.cores, k.detector.cores, k.runs.cores, k.threads.cores], [0.7, 1, 0.3, 0.05]);
  assert.deepEqual(k.runs.parts, [{ what: 'video', cores: 0.15 }, { what: 'moments', cores: 0.15 }], 'the runs\' CPU divided by what they said they used: 3 s and 3 s');
  assert.deepEqual([k.threads.names, k.threads.n, k.main.n], [['libuv-worker'], 1, 1]);
  assert.ok(Math.abs(k.outside.cores - 0.45) < 0.011, `the busy CPU that is not the server's: (0.6 + 0.3) / 2 (${k.outside.cores})`);
  assert.equal(w.rows[0].kind, 'detector', 'most first');
  assert.equal(cpuByWork([{ cpu: 10, split: null }]), null, 'nothing measured: no split');
});

test("a failed ffmpeg's error is what it said, not its closing lines", () => {
  const said = ['[mjpeg @ 0x55] No JPEG data found in image', 'Error while decoding stream #0:0', '[libx264 @ 0x56] frame I:0 Avg QP: 0.00 size: 0', '[out#0/mp4 @ 0x57] video:0kB audio:0kB subtitle:0kB', 'video:0kB audio:0kB subtitle:0kB other streams:0kB', 'Conversion failed!', 'bench: utime=0.031s stime=0.015s rtime=0.040s', 'bench: maxrss=28144kB'].join('\n');
  assert.equal(explainError(said), '[mjpeg @ 0x55] No JPEG data found in image Error while decoding stream #0:0');
});
