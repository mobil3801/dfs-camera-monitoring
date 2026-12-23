// Programs the server runs once and waits for (ffmpeg making one picture or the moments of one look's video: stream.js ffmpegOnce)
// are started by a small helper process of the server's, not by the server's own process.
//
// Why: starting a program first copies the starting process's memory map (Linux fork), and the server's is large
// with every model loaded (12.8 GB on the VPS, 2026-12-21). Each start then held the server's one thread for a few
// hundred milliseconds, about one start a second for the looks' videos: 19% of the thread's time was spent in spawn
// (metrics.js measureThread) and the thread was held up to 2.5 s at a time, so pages reacted slowly and camera
// frames reached face recognition in bursts (frames thrown away unread: faces.js WAIT_MAX).
//
// The helper is this file run as a process of a few tens of megabytes (startRunner, when the server starts, while
// the server itself is still small). Its starts cost next to nothing; what the program reads and what it wrote go
// between the two processes as messages. While there is no helper (not started: the tests; it ended and is being
// started again) a program is started here, as before: runOnce's answer is the same either way.
//
// Not for the cameras' own ffmpegs (stream.js Pipeline: started once and kept, their pictures read from pipes) nor
// for an alert clip's encoder (clips.js encode: one per alert, fed tens of megabytes).
import { fork, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Ending a program that reads a camera: asked to stop (SIGTERM), ffmpeg closes its input as on a normal end, and for
// an RTSP camera that sends the recorder TEARDOWN, which frees the recorder's session at once (checked against an
// RTSP server: a kill sends nothing, and a recorder then keeps the dead session until its own timeout). One that has
// not ended after END_GRACE_MS is killed. (The streams MOBIL lost for minutes after each restart, 2026-12-18, were
// not this: the store's side stopped answering new connections from the server while it answered another address.)
// ending: those not ended yet (allEnded waits for them).
export const END_GRACE_MS = 2000;
const ending = new Set();
export function endProcess(p) {
  if (!p || p.exitCode !== null || p.signalCode !== null) return;
  for (const s of [p.stdout, p.stdio?.[3], p.stdio?.[4]]) if (s) { s.removeAllListeners('data'); s.resume(); } // drained, so it can finish writing
  const done = new Promise(r => p.once('close', r));
  const kill = setTimeout(() => p.kill('SIGKILL'), END_GRACE_MS);
  ending.add(done); done.then(() => { clearTimeout(kill); ending.delete(done); });
  p.kill('SIGTERM');
}
// When every program being ended has ended, or END_GRACE_MS and a little have passed.
export const allEnded = () => Promise.race([Promise.all([...ending]), new Promise(r => setTimeout(r, END_GRACE_MS + 500))]);

// A program run once, in this process. input: what it reads on stdin (without one its stdin stays open, unread).
// timeoutMs: not ended by then, it is ended (endProcess) and the answer says timedOut, with what it had written.
// errMax: how much of what it said (stderr) is kept, the newest. Resolves { out: what it wrote (Buffer), err, code,
// timedOut }; rejects only when the program could not be started.
const running = new Set();
function run(file, args, { input = null, timeoutMs = 0, errMax = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(file, args, { windowsHide: true });
    const out = []; let err = '', timer = null;
    const done = r => { clearTimeout(timer); running.delete(p); resolve({ out: Buffer.concat(out), err, ...r }); };
    running.add(p);
    if (timeoutMs) timer = setTimeout(() => { endProcess(p); done({ code: null, timedOut: true }); }, timeoutMs);
    p.stdout.on('data', d => out.push(d));
    p.stderr.on('data', d => { err += d; if (err.length > errMax) err = err.slice(-errMax / 2); });
    p.on('error', e => { clearTimeout(timer); running.delete(p); reject(e); });
    if (input) { p.stdin.on('error', () => {}); p.stdin.end(input); }
    p.on('close', code => done({ code, timedOut: false }));
  });
}

// ---------- the server's side ----------
// helper: the helper process, null while there is none; jobs: id -> what was asked of it and who waits. A job the
// helper has not answered LATE_MS after the program's own time (the helper hangs) is answered as timed out, and the
// helper is ended: its 'exit' starts the next one.
const HELPER = '--runs-programs', RESTART_MS = 1000, LATE_MS = END_GRACE_MS + 3000;
let helper = null, wanted = false, seq = 0;
// The helper's process number while there is one (the CPU split counts it and what it starts: metrics.js).
export const runnerPid = () => helper?.pid || 0;
const jobs = new Map();
// The helper keeps the server's process alive only while a job waits for it (so a test that started one ends).
const hold = h => { if (h.channel) { if ([...jobs.values()].some(j => j.h === h)) h.channel.ref(); else h.channel.unref(); } };
const settle = (id, fn) => { const j = jobs.get(id); if (!j) return; jobs.delete(id); clearTimeout(j.timer); hold(j.h); fn(j); };

export function startRunner() {
  wanted = true;
  if (helper) return;
  let h;
  try { h = fork(fileURLToPath(import.meta.url), [HELPER], { serialization: 'advanced', execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); }
  catch (e) { console.warn(`[runner] The helper that starts programs could not be started (${e.message}); they are started by the server itself.`); return; }
  helper = h; h.unref(); hold(h);
  h.on('message', m => settle(m.id, j => (m.error ? j.reject(Object.assign(new Error(m.error), { code: m.code })) : j.resolve({ ...m, out: Buffer.from(m.out.buffer, m.out.byteOffset, m.out.byteLength) }))));
  h.on('error', e => console.warn(`[runner] The helper that starts programs: ${e.message}`));
  h.on('exit', () => {
    if (helper === h) helper = null;
    // What it had not answered is run here: nothing waits for the next helper.
    for (const [id, j] of jobs) if (j.h === h) settle(id, () => run(j.file, j.args, j.opts).then(j.resolve, j.reject));
    if (wanted) setTimeout(() => { if (wanted) startRunner(); }, RESTART_MS).unref();
  });
}
// Ends the helper; it ends its programs first (endProcess). Resolves when it has gone (one that has not, a little
// after the time its programs have to end, is killed).
export function stopRunner() {
  wanted = false;
  const h = helper; if (!h || h.exitCode !== null || h.signalCode !== null) return Promise.resolve();
  return new Promise(r => {
    const kill = setTimeout(() => h.kill('SIGKILL'), END_GRACE_MS + 1000);
    h.once('exit', () => { clearTimeout(kill); r(); });
    if (h.connected) h.disconnect(); else h.kill();
  });
}
// The one way a program is run once: by the helper when there is one, else here (run: the options and the answer).
export function runOnce(file, args, opts = {}) {
  const h = helper;
  if (!h?.connected) return run(file, args, opts);
  return new Promise((resolve, reject) => {
    const id = ++seq, here = () => settle(id, () => run(file, args, opts).then(resolve, reject));
    const timer = opts.timeoutMs ? setTimeout(() => { settle(id, () => resolve({ out: Buffer.alloc(0), err: '', code: null, timedOut: true })); h.kill(); }, opts.timeoutMs + LATE_MS) : null;
    jobs.set(id, { h, file, args, opts, resolve, reject, timer }); hold(h);
    try { h.send({ id, file, args, opts }, e => { if (e) here(); }); } catch { here(); }
  });
}

// ---------- the helper process ----------
// Runs what the server asks and answers each with its id. When the server goes (its end, or it ended this helper:
// the channel closes) or the helper is told to end, the programs still running are ended first.
if (process.argv[2] === HELPER && process.send) {
  const answer = m => { if (process.connected) process.send(m, () => { /* the server has gone: nobody to tell */ }); };
  process.on('message', m => run(m.file, m.args, m.opts).then(r => answer({ id: m.id, ...r }), e => answer({ id: m.id, error: e.message, code: e.code })));
  let quitting = false;
  const quit = () => { if (quitting) return; quitting = true; for (const p of running) endProcess(p); allEnded().then(() => process.exit(0)); };
  process.on('disconnect', quit); process.on('SIGTERM', quit); process.on('SIGINT', quit);
}
