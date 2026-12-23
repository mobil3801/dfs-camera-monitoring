// The server's health, measured in one place (Admin Panel → System, GET /api/admin/system): the machine (CPU,
// memory, disk, network), this process (memory, and how long its one thread was held up: the delay every request,
// video frame and AI result waits behind), the video pipelines with their ffmpeg programs, the AI calls, the
// connected browsers, and what the browsers report about their own trouble (script errors, live video that stalled
// or fell back: public/js/core.js report()). A sample is taken every SAMPLE_MS and kept for an hour; trouble goes
// to the server log when it starts and when it is over, and a summary line every LOG_MS, so the daily log files
// (storage.js) show how the server did at any time. While the thread is held up, what it is busy with is measured
// (measureThread) and said with the warning and in the log. What the CPU is used for, by kind of work, is read
// with every sample too (cpuSplit) and shown as the average of the last ten minutes (cpuByWork).
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Session } from 'node:inspector/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { STORAGE_DIR, VERSION } from './config.js';
import { disk } from './storage.js';
import { db, siteUsage } from './db.js';
import { pipelineStats, streamCounts, easeLoad, motionLight, motionEased, watchMotionCost, streamPids, onceCost } from './stream.js';
import { relayStatus, relayPid } from './relay.js';
import { runnerPid } from './runner.js';
import { cpuMeter } from './cpu.js';
import { clientCount } from './events.js';
import { aiStatus, aiTrouble } from './analyzer.js';
import { usageDay } from './openrouter.js';
import { fmtHM } from '../public/js/time.js';
import { serverWarnings } from './servers.js';
import { engineStatus } from './detector.js';
import { cameraHealth, healthWarnings } from './camera-health.js';

const SAMPLE_MS = 10e3, KEEP = 360, LOG_MS = 600e3, MAX_REPORTS = 100;
const startedAt = Date.now();
const samples = [];              // newest last: { t, cpu, load, mem, rss, loop, loopMax, rx, tx, pipelines, live, failing, frames, restarts, browsers, video, split }
const reports = [];              // newest first: what browsers reported
const gauges = {};               // name -> () => number: counts other modules keep (index.js: open video sockets)
const loop = monitorEventLoopDelay({ resolution: 20 });
let last = null, trouble = '';

// ---------- what holds the thread up ----------
// The thread is held up: HELD_MS or more at a time in each of the last six samples (a minute).
const HELD_MS = 250;
const threadHeld = () => { const recent = samples.slice(-6); return recent.length >= 6 && recent.every(x => x.loopMax >= HELD_MS); };
// A held-up thread says nothing about what holds it, and the server cannot be looked into from outside (seen on the
// VPS, 2026-12-21: 0.4 to 1.6 s at a time, the cause a guess). So while it is held up the server measures itself:
// Node's own profiler samples the thread for PROFILE_MS, and every sample is counted for the function of the app's
// own code that was running or had called what was (a file write counts for the function that wrote), else for the
// package or the part of Node.js it was in. At most once every PROFILE_GAP_MS; the profiler costs the thread a few
// percent while it runs. busiest: the last measurement, { t, ms, busy (% of the time the thread was not idle), top:
// [{ what, share (% of the time), in (the built-in it spent most of that in, when it is not its own code), from (the
// function of another of the app's files that called it for most of that: who had the shared helper do the work) }] }.
const PROFILE_MS = 10e3, PROFILE_GAP_MS = 1800e3, TOP = 6, APP = new URL('..', import.meta.url).href;
let busiest = null, measuring = false;
export function busiestOf(profile) {
  const nodes = new Map(profile.nodes.map(n => [n.id, n])), parent = new Map(), spent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  profile.samples.forEach((id, i) => spent.set(id, (spent.get(id) || 0) + Math.max(0, profile.timeDeltas[i] || 0)));
  const all = [...spent.values()].reduce((a, b) => a + b, 0) || 1, by = new Map();
  let idle = 0;
  for (const [id, us] of spent) {
    const leaf = nodes.get(id).callFrame;
    if (leaf.functionName === '(idle)') { idle += us; continue; }
    let own = null, caller = null, pkg = '';
    for (let n = id; n !== undefined && !caller; n = parent.get(n)) {
      const f = nodes.get(n).callFrame, lib = /\/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(f.url);
      if (lib) { if (!own) pkg ||= lib[1]; } else if (f.url.startsWith(APP)) { if (!own) own = f; else if (f.url !== own.url) caller = f; }
    }
    const what = own ? `${path.posix.basename(own.url)} ${own.functionName || '(a callback)'}, line ${own.lineNumber + 1}` : pkg ? `the ${pkg} package` : leaf.functionName === '(garbage collector)' ? "freeing memory (Node's garbage collector)" : 'Node.js itself';
    const e = by.get(what) || by.set(what, { us: 0, leaves: new Map(), callers: new Map() }).get(what), inside = own && leaf === own ? '' : leaf.functionName;
    const from = caller ? `${path.posix.basename(caller.url)} ${caller.functionName || '(a callback)'}` : '';
    e.us += us; if (inside) e.leaves.set(inside, (e.leaves.get(inside) || 0) + us); if (from) e.callers.set(from, (e.callers.get(from) || 0) + us);
  }
  const top = [...by].sort((a, b) => b[1].us - a[1].us).slice(0, TOP).map(([what, e]) => {
    const most = m => [...m].sort((a, b) => b[1] - a[1])[0] || [], [name, us] = most(e.leaves), [from, fromUs] = most(e.callers);
    return { what, share: Math.round(e.us / all * 100), in: name && !name.startsWith('(') && us >= e.us / 2 ? name : '', from: from && fromUs >= e.us / 2 ? from : '' };
  }).filter(x => x.share >= 1);
  return { busy: Math.round((all - idle) / all * 100), top };
}
export async function measureThread(ms = PROFILE_MS) {
  if (measuring) return busiest;
  measuring = true;
  const session = new Session();
  try {
    session.connect();
    await session.post('Profiler.enable'); await session.post('Profiler.start');
    await new Promise(r => setTimeout(r, ms));
    const { profile } = await session.post('Profiler.stop');
    busiest = { t: Date.now(), ms, ...busiestOf(profile) };
  } catch (e) { console.warn('[health] the thread could not be measured:', e.message); }
  finally { try { session.disconnect(); } catch { /* never connected */ } measuring = false; }
  return busiest;
}
const busiestText = b => `In ${Math.round(b.ms / 1000)} s measured at ${fmtHM(b.t)} the thread was busy ${b.busy}% of the time; most of it: ${b.top.map(x => `${x.what} ${x.share}%${x.in || x.from ? ` (${[x.in && `in ${x.in}`, x.from && `called from ${x.from}`].filter(Boolean).join(', ')})` : ''}`).join('; ') || 'nothing that stands out'}.`;

export const gauge = (name, fn) => { gauges[name] = fn; };

// ---------- what the CPU is used for ----------
// One sample's split (cpu.js cpuMeter; null where it cannot be read: not Linux, the first sample): { rows: [{ kind,
// cores, n, names }], made: the CPU seconds the ffmpegs run once said they used, by what they made (stream.js
// onceCost) }. The kinds: the server's own threads ('main', 'detector', 'faces', 'pictures', 'threads'), each
// camera stream's ffmpeg by its use and the stream it reads ('stream:ai:main'…), the helper with the ffmpegs it
// runs once ('runs'), the live relay ('relay'), an alert clip's encoder and whatever else the server ran and waited
// for ('clips'), and any other program it started ('programs').
const meter = cpuMeter();
let madeBefore = null;
function cpuSplit() {
  const rows = meter({ kinds: new Map([...streamPids(), [runnerPid(), 'runs'], [relayPid(), 'relay']].filter(([pid]) => pid)), rest: p => (!p || p.name === 'ffmpeg' ? 'clips' : 'programs') });
  const now = onceCost(), made = madeBefore && Object.fromEntries(Object.entries(now).map(([k, v]) => [k, v - madeBefore[k]]));
  madeBefore = now;
  return rows && { rows, made };
}
// The split over these samples (the last ten minutes), averaged: { seconds: how long they cover, cores: the
// machine's, rows: [{ kind, cores, n (threads or programs of it in the newest sample), names, parts }] most first };
// null while no sample has one. 'outside': what the machine's busy CPU holds beyond the server's own (the system,
// other programs on it). parts, of 'runs': its cores divided by what the runs made ([{ what, cores }]).
const SPLIT_SAMPLES = 60, round2 = v => Math.round(v * 100) / 100;
export function cpuByWork(of = samples.slice(-SPLIT_SAMPLES)) {
  const recent = of.filter(x => x.split); if (!recent.length) return null;
  const cores = os.cpus().length, by = new Map(), made = {}, newest = new Map(recent.at(-1).split.rows.map(r => [r.kind, r]));
  let outside = 0;
  for (const s of recent) {
    let own = 0;
    for (const r of s.split.rows) { by.set(r.kind, (by.get(r.kind) || 0) + r.cores); own += r.cores; }
    for (const [k, v] of Object.entries(s.split.made || {})) made[k] = (made[k] || 0) + v;
    outside += Math.max(0, s.cpu / 100 * cores - own);
  }
  const all = Object.values(made).reduce((a, b) => a + b, 0);
  const rows = [...by, ['outside', outside]].map(([kind, sum]) => {
    const c = sum / recent.length, r = { kind, cores: round2(c), n: newest.get(kind)?.n || 0 };
    if (newest.get(kind)?.names?.length) r.names = newest.get(kind).names;
    if (kind === 'runs' && all > 0) r.parts = Object.entries(made).filter(([, v]) => v > 0).map(([what, v]) => ({ what, cores: round2(c * v / all) })).sort((a, b) => b.cores - a.cores);
    return r;
  }).sort((a, b) => b.cores - a.cores);
  return { seconds: recent.length * SAMPLE_MS / 1000, cores, rows };
}

const cpuTimes = () => os.cpus().reduce((a, c) => { const t = c.times; a.busy += t.user + t.nice + t.sys + t.irq; a.all += t.user + t.nice + t.sys + t.irq + t.idle; return a; }, { busy: 0, all: 0 });
// Bytes in and out over the network since the machine (in Docker: the container) started; Linux only.
function netBytes() {
  try {
    let rx = 0, tx = 0;
    for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
      const [name, rest] = line.split(':'); if (!rest || name.trim() === 'lo') continue;
      const f = rest.trim().split(/\s+/); rx += +f[0]; tx += +f[8];
    }
    return { rx, tx };
  } catch { return null; }
}

function sample() {
  const now = Date.now(), cpu = cpuTimes(), net = netBytes(), pl = pipelineStats(), sec = last ? (now - last.t) / 1000 : 0;
  const frames = pl.reduce((n, p) => n + p.frames, 0);
  const s = {
    t: now, cpu: last && cpu.all > last.cpu.all ? Math.round((cpu.busy - last.cpu.busy) / (cpu.all - last.cpu.all) * 100) : 0,
    load: Math.round(os.loadavg()[0] * 100) / 100, mem: Math.round((1 - os.freemem() / os.totalmem()) * 100), rss: process.memoryUsage.rss(),
    // The thread's delay in ms: usual (mean) and worst of this sample.
    loop: Math.max(0, Math.round((loop.mean / 1e6 - 20) * 10) / 10) || 0, loopMax: Math.max(0, Math.round(loop.max / 1e6 - 20)) || 0,
    // Mbit/s; null where it cannot be measured (netBytes)
    rx: !net ? null : sec && last.net ? Math.round((net.rx - last.net.rx) * 8 / sec / 1e4) / 100 : 0, tx: !net ? null : sec && last.net ? Math.round((net.tx - last.net.tx) * 8 / sec / 1e4) / 100 : 0,
    pipelines: pl.length, live: pl.filter(p => p.status === 'live').length, failing: pl.filter(p => p.status === 'error').length,
    fps: sec ? Math.max(0, Math.round((frames - last.frames) / sec * 10) / 10) : 0, restarts: streamCounts.restarts, damaged: streamCounts.damaged,
    browsers: clientCount(), video: Object.fromEntries(Object.entries(gauges).map(([k, fn]) => [k, fn()])), split: cpuSplit()
  };
  loop.reset();
  last = { t: now, cpu, net, frames };
  samples.push(s); if (samples.length > KEEP) samples.shift();
  return s;
}

// Every video stream with its camera: { ...pipelineStats, camId, profile, name, siteId }.
const streams = () => pipelineStats().map(p => { const [camId, profile] = p.key.split(':'), cam = db.cameras.find(c => c.id === camId); return { ...p, camId, profile, name: cam?.name || camId, siteId: cam?.siteId }; });

// The CPU has been full (90% or more) for the last n samples: a minute is a warning; after EASE_SAMPLES (three
// minutes: longer than the encoding of a few alert clips keeps it busy) the AI's streams stop decoding every frame
// (stream.js easeLoad), which starts each of them anew.
const EASE_SAMPLES = 18;
const cpuFull = (n = 6) => { const recent = samples.slice(-n); return recent.length >= n && recent.every(x => x.cpu >= 90); };
// What is wrong right now, in words an operator can act on ([] = all well).
// sees(siteId): the sites whose cameras' health is told (the System tab: the user's; the log: all).
// measured: with what the thread was last measured to be busy with (the System tab; the log has its own line of it).
function warnings(s = samples.at(-1), sees = () => true, measured = false) {
  if (!s) return [];
  const out = [], cores = os.cpus().length, d = disk(STORAGE_DIR), light = motionLight(), eased = motionEased();
  if (cpuFull()) out.push(`The server's CPU has been at ${s.cpu}% for a minute: video and AI results arrive late. Fewer cameras on the main stream, or a bigger server, help.`);
  if (light) out.push(`The CPU was full, so until ${fmtHM(light)} the AI follows movement on each stream's keyframes only: a movement is noticed up to a few seconds later.`);
  else if (eased) out.push(`${eased} camera${eased === 1 ? ' is' : 's are'} followed on keyframes only (a movement is noticed up to a few seconds later): decoding every frame of every sub-stream would take more than a tenth of the server's CPU.`);
  if (threadHeld()) out.push(`The server's main thread is held up (up to ${s.loopMax} ms at a time): pages and live video react slowly.${measured && busiest && s.t - busiest.t < PROFILE_GAP_MS * 2 ? ' ' + busiestText(busiest) : ''}`);
  if (s.mem >= 92) out.push(`Memory is ${s.mem}% full.`);
  if (d.size && d.free / d.size < 0.08) out.push(`The storage disk is almost full: ${(d.free / 1e9).toFixed(1)} GB free.`);
  if (os.platform() !== 'win32' && s.load > cores * 1.5) out.push(`Load ${s.load} on ${cores} CPU cores: more work is waiting than the server can do.`);
  if (s.failing) out.push(`${s.failing} of ${s.pipelines} video streams ${s.failing === 1 ? 'is' : 'are'} not delivering (see Video streams below).`);
  const relay = relayStatus(); if (relay.installed && !relay.ready) out.push(`The live video relay (go2rtc) is not running: ${relay.error || 'starting'}. Live view uses JPEG frames meanwhile.`);
  // A site whose AI calls mostly fail (analyzer.js aiTrouble): its alert rules are not being judged. The error is in
  // AI engine below (not here, so the log names the trouble once, not at every new wording of the error).
  for (const site of db.sites) { const t = aiTrouble(site.id); if (t) out.push(`${site.name}: ${t.failed} of the last ${t.looks} AI looks failed: its alert rules are not being judged on those frames. Check the AI key and model (Settings → AI models); the last error is in AI engine below.`); }
  out.push(...serverWarnings()); // a site server that does not answer its console (servers.js)
  out.push(...healthWarnings(sees)); // a camera that is offline, frozen, blurred, turned... (camera-health.js)
  return out;
}

// A browser's report (core.js report()): kind 'error' (a script error) or 'video' (live video trouble). Kept in
// memory and written to the log, a line each.
export function noteReport(user, body, ua) {
  // One line each in the log: a report's own line breaks (and other control characters) are spaces there.
  const line = (v, max) => String(v || '').replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, max);
  const r = { t: Date.now(), user, kind: body?.kind === 'video' ? 'video' : 'error', msg: line(body?.msg, 300), page: line(body?.page, 60), build: line(body?.build, 12), ua: line(ua, 160) };
  if (!r.msg) return;
  reports.unshift(r); reports.length = Math.min(reports.length, MAX_REPORTS);
  console.warn(`[browser] ${r.kind} ${r.user} ${r.page}: ${r.msg}`);
}

// Everything the System tab shows. siteIds(id): whether this user sees that site whole; the video streams and AI
// numbers of the other sites are left out.
export function systemStatus(siteIds) {
  const s = samples.at(-1) || sample(), d = disk(STORAGE_DIR), day = usageDay();
  return {
    now: { ...s, split: undefined }, warnings: warnings(s, siteIds, true), history: samples.map(x => ({ t: x.t, cpu: x.cpu, mem: x.mem, loop: x.loopMax, rx: x.rx, fps: x.fps })),
    cpu: cpuByWork(),
    host: { name: os.hostname(), platform: `${os.type()} ${os.release()}`, cores: os.cpus().length, cpuModel: os.cpus()[0]?.model || '', memTotal: os.totalmem(), node: process.version, version: VERSION, startedAt, disk: d },
    relay: relayStatus(),
    pipelines: streams().filter(p => siteIds(p.siteId)),
    ai: db.sites.filter(x => !x.serverId && siteIds(x.id)).map(x => { // a site on its own server has its AI numbers there
      const a = aiStatus(x.id), u = siteUsage(x.id).byDay[day] || {}, ran = Object.values(a.agents).filter(g => g.runs);
      return { siteId: x.id, name: x.name, enabled: a.hasKey, cameras: Object.keys(a.cameras).length, inFlight: a.inFlight, calls: u.calls || 0, errors: u.errors || 0, cost: u.cost || 0,
        avgMs: ran.length ? Math.round(ran.reduce((n, g) => n + g.avgMs, 0) / ran.length) : 0, lastError: a.lastError, lastErrorAt: a.lastErrorAt };
    }),
    engine: aiStatus(db.sites[0]?.id).engine, reports,
    detection: engineStatus(), cameraHealth: cameraHealth(siteIds)
  };
}

export function startMetrics() {
  loop.enable();
  sample();
  setInterval(() => {
    // Logged when the kind of trouble changes, not every time one of its numbers does.
    const s = sample();
    if (cpuFull(EASE_SAMPLES)) easeLoad();
    watchMotionCost();
    if (threadHeld() && !measuring && s.t - (busiest?.t || 0) >= PROFILE_GAP_MS) measureThread().then(b => { if (b) console.warn(`[health] Main thread: ${busiestText(b)}`); });
    const w = warnings(s).join(' '), kind = w.replace(/[\d.]+/g, '#');
    // The log also names the streams that deliver nothing (the System tab lists them itself).
    const down = s.failing ? ' Not delivering: ' + streams().filter(p => p.status === 'error').map(p => `${p.name} (${p.profile}): ${p.error || 'no error message'}`).join('; ') : '';
    if (kind !== trouble) { if (w) console.warn(`[health] ${w}${down}`); else console.log('[health] All well again.'); trouble = kind; }
  }, SAMPLE_MS).unref();
  setInterval(() => {
    const s = samples.at(-1), since = samples.slice(-LOG_MS / SAMPLE_MS), avg = k => Math.round(since.reduce((n, x) => n + x[k], 0) / since.length);
    console.log(`[health] cpu ${avg('cpu')}% load ${s.load} mem ${s.mem}% app ${Math.round(s.rss / 1e6)} MB thread delay max ${Math.max(...since.map(x => x.loopMax))} ms, net in ${s.rx ?? '?'} Mbit/s, streams ${s.live}/${s.pipelines} live (${s.restarts} restarts and ${s.damaged} damaged pictures left out since start), ${s.browsers} browsers`);
    const work = cpuByWork(since);
    if (work) console.log(`[health] cpu by work, in cores of ${work.cores}: ${work.rows.filter(r => r.cores >= 0.05).map(r => `${r.kind} ${r.cores}${r.parts ? ` (${r.parts.map(p => `${p.what} ${p.cores}`).join(', ')})` : ''}`).join(', ') || 'next to none'}`);
  }, LOG_MS).unref();
}
