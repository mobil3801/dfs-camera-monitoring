// Where the server's CPU goes, by kind of work (Admin Panel → System, "CPU by kind of work": metrics.js reads it
// with every sample). The machine's own figure says how full the CPU is, not what fills it, and the server cannot
// be looked into from outside (the VPS, 2026-12-23: 88% at night with two sites, the split between the detectors,
// ffmpeg and the main thread a guess). Linux only: it is read from /proc, where every thread and every program has
// its own count of the CPU time it used; elsewhere there is no split (null).
//
// - The server's own process, by thread: its main thread (the one every request, video frame and AI result passes
//   through); the worker threads, by the name each gives itself as it starts (nameThread: 'detector', 'faces',
//   'pictures'); and the rest ('threads': Node's own pool for files and memory, and any thread nobody named). A
//   thread is born with the name of the thread that started it, so the threads the engine starts for a worker's
//   models count for that worker's kind. Threads the engine keeps for all its users count for whichever started them.
// - The programs it started, each under the kind its starter is known by (kinds: a camera's ffmpeg by its use, the
//   helper that runs ffmpeg once with everything it starts, the live relay), or what `rest` says of one the server
//   started itself and nobody named.
// - A program that ended between two readings is no longer there to be read. What it used is in its starter's count
//   of the programs it waited for, and is taken from there, under the starter's kind (`rest()` for the server's own).
import fs from 'node:fs';
import { isMainThread } from 'node:worker_threads';

// /proc counts CPU time in hundredths of a second. A named thread is called THREAD + its kind (15 characters at most).
const TICKS = 100, THREAD = 'dfs-';

// A thread's or a program's line in /proc (…/stat): { name, ppid (its starter), sec (the CPU seconds it used, all
// its threads for a program), waited (those of the programs it waited for) }; null when it is not there (any more).
// The name stands in brackets and may itself hold spaces and brackets.
function statOf(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const at = text.lastIndexOf(')'); if (at < 0) return null;
  const f = text.slice(at + 2).split(' ');
  return { name: text.slice(text.indexOf('(') + 1, at), ppid: +f[1], sec: (+f[11] + +f[12]) / TICKS, waited: (+f[13] + +f[14]) / TICKS };
}
// CPU seconds a program has used so far, all its threads; null where there is no /proc.
export const cpuSeconds = pid => statOf(`/proc/${pid}/stat`)?.sec ?? null;

// A worker thread names itself, first thing: before it loads a model, so the threads the engine starts for it carry
// the name too. Written through the thread's own numbered folder (Docker's default rules refuse a write under a
// /proc name that is not a number). Where it cannot be written its work counts as 'threads'.
export function nameThread(kind) {
  if (isMainThread) return;
  try { fs.writeFileSync(`/proc/${fs.readlinkSync('/proc/thread-self')}/comm`, THREAD + kind); } catch { /* not Linux, or not allowed */ }
}

// A meter: each call reads everything and answers what was used since the call before, as
// [{ kind, cores (CPU cores it kept busy), n (threads or programs of that kind now), names (of 'threads': the three
// thread names that used most) }]; null at the first call and where /proc cannot be read.
//   kinds: Map of a program's pid -> the kind it and everything it starts count for
//   rest(p): the kind of a program the server started that is in none of them (p: its statOf), and with no p of
//            what the server's own ended programs used
// root, self: where /proc is and whose process this is (the tests').
export function cpuMeter({ root = '/proc', self = process.pid } = {}) {
  let last = null; // { t, threads: Map(tid -> sec), procs: Map(pid -> statOf) }
  return function read({ kinds = new Map(), rest = () => 'programs', now = Date.now() } = {}) {
    let tids, pids;
    try { tids = fs.readdirSync(`${root}/${self}/task`); pids = fs.readdirSync(root).filter(d => /^\d+$/.test(d)).map(Number); } catch { return null; }
    const used = new Map(); // kind -> { sec, n, names: Map(name -> sec) }
    const add = (kind, sec, n = 0, name = '') => {
      const u = used.get(kind) || used.set(kind, { sec: 0, n: 0, names: new Map() }).get(kind);
      u.sec += Math.max(0, sec); u.n += n;
      if (name) u.names.set(name, (u.names.get(name) || 0) + Math.max(0, sec));
    };
    // What one used since the last reading: all of it when it was not there then (it began since), or when its count
    // is lower than then (another one under the same number).
    const since = (sec, before) => sec - (before <= sec ? before : 0);

    const threads = new Map();
    for (const tid of tids) {
      const s = statOf(`${root}/${self}/task/${tid}/stat`); if (!s) continue;
      const kind = +tid === self ? 'main' : s.name.startsWith(THREAD) ? s.name.slice(THREAD.length) : 'threads';
      threads.set(tid, s.sec);
      add(kind, since(s.sec, last?.threads.get(tid)), 1, kind === 'threads' ? s.name : '');
    }

    const procs = new Map();
    for (const pid of pids) { const s = statOf(`${root}/${pid}/stat`); if (s) procs.set(pid, s); }
    // A program's kind: its own or its nearest starter's in `kinds`, else rest() for one the server started; null for
    // the server itself (counted by thread above) and for what it did not start.
    const kindOf = pid => {
      if (pid === self) return null;
      for (let p = pid, hops = 0; p && hops < 32; p = procs.get(p)?.ppid, hops++) {
        if (kinds.has(p)) return kinds.get(p);
        if (p === self) return rest(procs.get(pid));
      }
      return null;
    };
    for (const [pid, s] of procs) {
      const kind = kindOf(pid), before = last?.procs.get(pid);
      if (kind) add(kind, since(s.sec, before?.sec), 1);
      // The programs it waited for since the last reading, less what was already read of those seen then.
      if (pid !== self && !kind) continue;
      let ended = since(s.waited, before?.waited);
      for (const [c, was] of last?.procs || []) if (was.ppid === pid && !procs.has(c)) ended -= was.sec + was.waited;
      if (ended > 0) add(kind || rest(), ended);
    }

    const sec = last ? (now - last.t) / 1000 : 0;
    last = { t: now, threads, procs };
    if (sec <= 0) return null;
    const round = v => Math.round(v * 1000) / 1000;
    return [...used].map(([kind, u]) => ({ kind, cores: round(u.sec / sec), n: u.n,
      ...(kind === 'threads' && { names: [...u.names].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name]) => name) }) }));
  };
}
