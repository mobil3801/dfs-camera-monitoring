// The server's CPU tuning (README "Detection engine"): how many detector threads it runs and how many processor
// threads each model run uses, measured once on its own processor instead of guessed from its number of cores. The
// person check's model (YOLOX-S, on the detection engine: inference.js) runs for a few seconds in every candidate
// layout, all threads at once as when every camera is busy, and the layout that checks the most pictures a second
// wins; within CLOSE of the most, the one that takes the least time a picture, then the one with the fewest threads in
// all. At most cores - SPARE threads in all: the video streams, the face threads and the motion strips need the rest;
// and at most as many detector threads as half the server's memory holds (memoryWorkers).
// A site server is tuned while it is installed (servers.js, the "CPU tuning" step); any server from Admin Panel →
// System (Tune). The result is kept in DATA_DIR/tuning.json, for the processor it was measured on: on another one (a
// bigger plan, a moved server) it no longer applies and the detector goes by its cores again (detector.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { writeFileAtomic } from './storage.js';

const SPARE = 2, MIN_BUDGET = 2, CLOSE = 0.05;
const RUN_THREADS = [1, 2, 4];
const file = () => path.join(DATA_DIR, 'tuning.json');
// The memory of one detector thread with every model loaded (detector.js, on OpenVINO, measured 2026-12-20): CLIP's
// picture model alone takes about 1.2 GB (the engine runs its 8-bit weights at full size), the others and OpenCV
// about 0.5 GB; the goods detector 0.2 GB more (2026-12-21). The detector threads take at most MEM_SHARE of the
// server's memory (in MB): the detector threads it holds, at least one (detector.js poolSize; servers.js judge counts
// them too).
export const DETECTOR_MB = 1900;
const MEM_SHARE = 0.5;
export const memoryWorkers = (memMb = os.totalmem() / 2 ** 20) => Math.max(1, Math.floor(memMb * MEM_SHARE / DETECTOR_MB));
// This server's processor: its name and its cores (the tuning applies to that pair only).
export const processor = () => ({ cpu: (os.cpus()[0]?.model || 'unknown').trim(), cores: os.availableParallelism() });

// The layouts worth measuring on a processor with this many cores, on a server with this much memory (MB): [{ threads
// (a model run's), workers (detector threads) }], threads x workers at most the budget.
export function candidates(cores, memMb = os.totalmem() / 2 ** 20) {
  const budget = Math.max(MIN_BUDGET, cores - SPARE), most = memoryWorkers(memMb), out = [];
  for (const threads of RUN_THREADS) for (let workers = 1; workers <= most && threads * workers <= budget; workers++) out.push({ threads, workers });
  return out;
}
// The layout to run, from the measured ones ([{ threads, workers, perSecond, ms }]): see the top.
export function choose(results) {
  const ok = results.filter(r => r.perSecond > 0);
  if (!ok.length) return null;
  const best = Math.max(...ok.map(r => r.perSecond));
  return ok.filter(r => r.perSecond >= best * (1 - CLOSE)).sort((a, b) => a.ms - b.ms || a.threads * a.workers - b.threads * b.workers)[0];
}
// The tuning measured on this processor, or null (never tuned, or tuned on another one). Read once, then kept.
let kept;
export function savedTuning() {
  if (kept === undefined) try { kept = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { kept = null; }
  const p = processor();
  return kept && kept.cpu === p.cpu && kept.cores === p.cores && kept.threads > 0 && kept.workers > 0 ? kept : null;
}
// Measures every candidate with bench(threads, workers) -> { perSecond, ms } (detector.js benchmark: the real model in
// that many threads), saves the choice and returns it: { cpu, cores, threads, workers, perSecond, ms, at, results }.
export async function tune(bench) {
  const p = processor(), results = [];
  for (const c of candidates(p.cores)) {
    try { results.push({ ...c, ...await bench(c.threads, c.workers) }); }
    catch (e) { results.push({ ...c, perSecond: 0, ms: 0, error: e.message }); }
  }
  const pick = choose(results);
  if (!pick) throw new Error(`The detector could not be measured: ${results.find(r => r.error)?.error || 'no layout ran'}`);
  const t = { ...p, threads: pick.threads, workers: pick.workers, perSecond: pick.perSecond, ms: pick.ms, at: Date.now(), results };
  writeFileAtomic(file(), JSON.stringify(t, null, 1));
  kept = t;
  return t;
}
