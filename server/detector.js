// The person check's detector (analyzer.js, stage 1b): tells whether anyone (or a vehicle) is in a picture, on the
// server, so the vision AI is not paid to look at a movement with nobody in it. The person tracker (people.js) uses it
// too, at a lower priority: its pictures are taken only while the detector has little else to do (LOW_QUEUE), so
// the check never waits behind them. YOLOX-S (OpenCV Zoo, Apache-2.0, 36 MB, downloaded once: models.js) on worker
// threads (detector-worker.js), on the server's detection engine (OpenVINO: inference.js, with OpenCV for the
// pictures: cv.js), about 40 ms a picture on the store's server (an 8-core AMD EPYC, two threads a run). Needs no AI key
// and sends nothing out. The analyzer starts it while a camera needs it (wantDetector, from its reconcile) and it stops a
// minute after none does. Anything that goes wrong (not started yet, too busy, no answer in time, a crash) makes
// detect reject, and the analyzer then looks at the camera exactly as it would without the check.
// The same thread holds the pose model (MediaPipe BlazePose, OpenCV Zoo, Apache-2.0, 5.6 MB, about 6 ms a person):
// the tracker's pictures on a camera a theft rule watches ask for the people's poses too (detect's pose), for the
// concealment gesture (people.js arms). When its download fails the person check runs without it, and tries again
// at its next start. Those pictures also ask for the hands pass (detect's hands: the merchandise in people's hands,
// people.js followItems), made only while the picture's thread has nothing else waiting: it never delays the check, and on
// a busy detector the tracker follows the items the whole picture shows. It has two models of its own, downloaded when a
// camera first asks for it (EXTRA goods): the goods detector (D-FINE-S trained on Objects365, Apache-2.0, 42 MB, about
// as long a run as the person check's) and the palm detector below; until they are there it uses the person check's.
// One thread is not enough for a store's cameras: measured on 16 cameras (2026-12-20), it was busy 59 % of the time
// and still refused 43 % of the tracker's pictures, so a camera's tracker got a picture every 1-5 s instead of every
// second and the cash watch one every 8-10 s. So a server with the cores for it runs more than one such thread, each
// with every model, and a picture goes to the one with the fewest waiting (pickThread). How many, and how many
// processor threads each model run uses, the server's CPU tuning measured on its own processor (tuning.js); a server
// not tuned runs THREADS a run and poolSize threads (2 on 8 cores, 1 below that).
// The person tracker's pictures also ask for the faint people (faint: FAINT_SCORE up to CHECK_SCORE), marked so:
// ByteTrack keeps a person's track with them (people.js), nothing else counts them. The camera health check
// (camera-health.js) has a picture of each camera read here now and then (detect's health: sharpness, light, outline),
// at the same low priority.
// The cash watch (cash-watch.js) uses the thread too, at the same low priority, with two models of its own that are
// downloaded when a camera first needs them (detect's cash; cashState): a palm detector for the hands (MediaPipe, OpenCV
// Zoo, Apache-2.0, 3.9 MB, about 6 ms a tile) and a picture model that tells bank notes from what else a hand holds
// (CLIP ViT-B/16's picture half, OpenAI, MIT, 87 MB, about 130 ms a cut: detector-worker.js). The scene cues of a site
// whose AI looks on cues use that picture model too (detect's scene; analyzer.js watchScene), at the same low priority.
// The plate reader (analyzer.js readPlates) uses the thread too, at the same low priority, with FastALPR's two models
// (MIT), downloaded when a camera first reads plates (detect's plates; platesReady): a plate finder (open-image-models'
// YOLOv9-t, 7.8 MB) and a plate reader (fast-plate-ocr's cct_s_v2_global, 5.3 MB). They are freed again once no camera
// has read plates for IDLE_STOP_MS (wantPlates: the Vehicles page's switch off, the rules about vehicles off).
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { MODELS, ensureModel, engineCache, modelFiles } from './models.js';
import { savedTuning, tune, processor, memoryWorkers } from './tuning.js';
import { FFMPEG } from './config.js';

// How sure the detector must be of an object to count it (the person check, the person tracker, the server's own
// rules: analyzer.js), and of a person to keep a track ByteTrack already follows (faint: people.js).
export const CHECK_SCORE = 0.25, FAINT_SCORE = 0.1;
const THREADS = 2;          // a model run's threads on a server not tuned: YOLOX alone took 115-146 ms a picture with 2, 211-226 ms with 1 (2026-12-16)
const TIMEOUT_MS = 4000;    // a picture not checked by then is not checked (the analyzer looks as it would without)
const MAX_QUEUE = 6;        // pictures given to a thread and not answered yet; more are refused at once
const MAX_POOL = 3;         // the threads at most: each uses up to THREADS cores, and the streams and the face workers need theirs
const IDLE_STOP_MS = 60e3;  // no camera has needed it for this long: the thread ends and frees the model's memory
const RETRY_MS = 60e3;      // after an error (a failed download, a crash) it starts again this long after
const LOAD_MS = 60e3;       // a thread that has not loaded its models by then does not start

const LOW_QUEUE = 2;        // a low-priority picture (the tracker's) is refused while this many are waiting already (at every thread)
const CASH_QUEUE = 3;       // the cash watch's: one more may wait (a hand is followed only from picture to picture, and its picture is a quarter of the tracker's work)
const LATE_LIMIT = 3;        // this many pictures in a row a thread did not answer in time: the threads are ended and started anew
// The threads a server not tuned runs: one for every four cores (the rest stay with the streams, the face workers and
// the looks' videos), at least one and at most MAX_POOL, and no more than its memory holds (memMb: tuning.js
// memoryWorkers). 8 cores: 2 threads, up to 4 cores while every camera is busy.
export const poolSize = (cores = os.availableParallelism(), memMb = os.totalmem() / 2 ** 20) => Math.max(1, Math.min(MAX_POOL, Math.floor(cores / 4), memoryWorkers(memMb)));
// The threads this server runs and each run's processor threads: its tuning's (tuning.js; no more than its memory
// holds now), else poolSize and THREADS.
export function layout() {
  const t = savedTuning();
  return t ? { threads: t.threads, workers: Math.min(t.workers, memoryWorkers()), tuned: true } : { threads: THREADS, workers: poolSize(), tuned: false };
}
// The thread a picture goes to: the one with the fewest waiting (queues: the pictures waiting at each, Infinity while it
// loads models), or -1 when that one has `limit` waiting already (queueLimit).
export function pickThread(queues, limit) {
  let i = 0;
  for (let k = 1; k < queues.length; k++) if (queues[k] < queues[i]) i = k;
  return !queues.length || queues[i] >= limit ? -1 : i;
}
// How many pictures may wait at a thread before one more is refused: the check's MAX_QUEUE, a low-priority one
// LOW_QUEUE (the tracker's, a scene picture, the plate watch's and the plate reader's), the cash watch's CASH_QUEUE.
export const queueLimit = (low, cash) => !low ? MAX_QUEUE : cash ? CASH_QUEUE : LOW_QUEUE;
// checks: pictures answered (the check's, the tracker's and the plate watch's), tracked: the tracker's and the plate
// watch's among them (analyzer.js watchPlates), busy: the low-priority pictures refused because the detector had
// enough to do; pose: the pose model ('off' until the thread starts, 'ready', or why it is missing), poses: the
// people it looked at, poseMs: the time that took a picture (on average); hands: the hands pass's regions looked at,
// handsMs: their time a picture that had any (on average); goods: the hands pass's own models (as cash); cash: the
// cash watch's models ('off' until a camera needs them, 'downloading', 'ready', or why they are missing), cashRuns:
// its pictures, cashMs: the time one takes (on average); sceneRuns, sceneMs: the same for the scene pictures; plates,
// plateRuns, plateMs: the same for the plate reader's models and pictures.
const state = { status: 'off', error: '', errorAt: 0, checks: 0, failed: 0, avgMs: 0, tracked: 0, busy: 0, pose: 'off', poses: 0, poseMs: 0, hands: 0, handsMs: 0, goods: 'off', goodsAt: 0, cash: 'off', cashAt: 0, cashRuns: 0, cashMs: 0, sceneRuns: 0, sceneMs: 0, plates: 'off', platesAt: 0, plateRuns: 0, plateMs: 0, healthRuns: 0, healthMs: 0 };
// pool: the running threads, [{ w, queued, late, loading }] (queued: its pictures not answered yet, late: those in a
// row not answered in time, loading: it loads models, giveModels); empty while the detector is off. One list object per start: ensureModels and the threads'
// handlers tell by it whether the pool they belong to is still the running one. platesWantedAt: when a camera last read
// plates (wantPlates).
let pool = [], starting = null, seq = 0, wantedAt = 0, platesWantedAt = 0, standIn = null, tuning = null;
const waiting = new Map(); // id -> { resolve, reject, timer, low, slot, load }
// A time a picture takes, on average: the last one weighs a tenth.
const ease = (avg, ms) => avg ? Math.round(avg * 0.9 + ms * 0.1) : ms;

// Tests: a stand-in for the model, fn(jpeg, { region, want, pose, hands, people, still, cash, scene, plates }) -> objects (or a
// promise of them; for a cash picture a list with its `cash`: { hands, cells }, for a scene picture one with its
// `scene`, for a plate picture one with its `plates`); null puts the model back.
export function useDetector(fn) { standIn = fn; }
// The models downloaded once a camera needs them, by what needs them (state[kind] says how they are): the cash
// watch's (cash-watch.js asks: cashReady), the hands pass's (detect asks) and the plate reader's (analyzer.js asks:
// platesReady). Once downloaded every thread loads them (detector-worker.js LOADERS), one thread after another and one
// kind after another: the first makes the engine's cache for the rest, and the others go on with the pictures meanwhile
// (all at once, at a model's first start on the store's server, no thread answered for over 4 s and the check stopped:
// 2026-12-21). What fails is tried again RETRY_MS later.
const EXTRA = {
  cash: { models: ['palm', 'clip'], ready: 'Cash watch ready (palm detector and bank note model on the server).' },
  goods: { models: ['goods', 'palm'], ready: 'Goods detector ready (D-FINE-S, with the palm detector, for the merchandise in people\'s hands).' },
  plates: { models: ['plateDet', 'plateOcr'], ready: 'Plate reader ready (FastALPR plate finder and plate reader on the server).' }
};
let loads = Promise.resolve(); // the kinds being loaded, one after another
// Has a thread load a kind's models (files; null: free them): it gets no pictures until it has.
const giveModels = (slot, kind, files) => new Promise((resolve, reject) => {
  const id = ++seq, timer = setTimeout(() => fail(`A detector thread did not load its models within ${LOAD_MS / 1000} s`), LOAD_MS);
  waiting.set(id, { resolve, reject, timer, slot, load: true }); slot.queued++; slot.loading = true;
  slot.w.postMessage({ id, load: kind, files });
});
function ensureModels(kind) {
  const x = EXTRA[kind], at = kind + 'At';
  if (state[kind] === 'ready' || state[kind] === 'downloading' || (state[kind] !== 'off' && Date.now() - state[at] < RETRY_MS)) return;
  const p = pool; state[kind] = 'downloading';
  Promise.all(x.models.map(m => ensureModel(MODELS[m]))).then(files => {
    const load = loads.then(async () => { for (const slot of p) if (pool === p) await giveModels(slot, kind, files); });
    loads = load.catch(() => {});
    return load;
  }).then(() => {
    if (pool !== p) { state[kind] = 'off'; return; } // the threads were ended meanwhile: the next picture asks again
    state[kind] = 'ready';
    console.log('[check]', x.ready);
  }).catch(e => {
    if (pool !== p) { state[kind] = 'off'; return; }
    state[kind] = e.message; state[at] = Date.now(); console.warn('[check]', e.message);
  });
}
// Whether pictures that need those models can be given now (asks for the models when they are not there yet).
function modelsReady(kind) {
  if (standIn) return true;
  if (state.status !== 'ready' || !pool.length) return false;
  ensureModels(kind);
  return state[kind] === 'ready';
}
// The cash watch's pictures. The same answers for the scene pictures: their picture model is one of the two.
export const cashReady = () => modelsReady('cash');
// The goods detector's (the hands pass's, which asks for its models itself: detect).
export const goodsReady = () => modelsReady('goods');
// The plate reader's pictures.
export const platesReady = () => modelsReady('plates');
// From the analyzer's reconcile (every 5 s): on = a camera reads plates now. Once none has for IDLE_STOP_MS, every
// thread frees the plate reader's models (a camera that reads plates again has them given anew: platesReady).
export function wantPlates(on) {
  if (standIn) return;
  if (on) { platesWantedAt = Date.now(); return; }
  if (state.plates !== 'ready' || Date.now() - platesWantedAt <= IDLE_STOP_MS) return;
  state.plates = 'off';
  for (const slot of pool) giveModels(slot, 'plates', null).catch(() => {});
  console.log('[check] Plate reader stopped: no camera reads plates.');
}
export const detectorReady = () => !!standIn || state.status === 'ready';

// The objects in a JPEG of at least minScore: [{ label, score, box: [x, y, w, h] as fractions, zoomed? }]
// (detector-worker.js), with the picture's width / height as the list's `aspect` (the model's answers; a stand-in's
// have none). region, want: the zoomed pass (detector-worker.js). low: the tracker's picture, refused at once while
// LOW_QUEUE pictures are waiting at every thread (the cash watch's: CASH_QUEUE). pose: the people's poses too
// (detector-worker.js), when the pose model is there; hands: the hands pass too, for these people first ({ first,
// skip }: people.js handsTurn; detector-worker.js), dropped while a picture is waiting at its thread. people: the
// people's boxes in this picture, already found (a sharper cut of them: analyzer.js sharpPoses): the model does not
// look for objects, only the poses and the hands pass are made. The list also carries the picture's width and height
// in pixels. still: the list carries the picture small and in grayscale too (gray: still.js). cash: the cash watch's picture instead ({ score, cells, all, people }: detector-worker.js; after
// cashReady()): the list is empty and carries `cash`: { hands, cells }, and `ms`, the time it took. scene: a scene
// picture instead ({ names, people }: detector-worker.js; after cashReady()): the list is empty and carries `scene`:
// { <name>: [{ box, score, like }] }. plates: a plate picture instead ({ region? }: detector-worker.js; after
// platesReady()): the list is empty and carries `plates`: [{ box, score, text, chars, conf }]. faint: the people from
// this score up too (FAINT_SCORE, under minScore: `faint: true`, with no pose). health: a camera health picture
// instead (camera-health.js): the list is empty and carries `health` (detector-worker.js).
export function detect(jpeg, minScore, { region = null, want = null, low = false, pose = false, hands = null, people = null, still = false, cash = null, scene = null, plates = null, faint = 0, health = false } = {}) {
  if (standIn) return Promise.resolve().then(() => standIn(jpeg, { region, want, pose, hands, people, still, cash, scene, plates, faint, health })).then(objects => {
    if (plates) return Object.assign([], { plates: objects.plates || [], ms: 0 });
    if (health) return Object.assign([], { health: objects.health || null, ms: 0 });
    if (objects.cash || objects.scene || scene) return Object.assign([], { cash: objects.cash, scene: objects.scene, ms: 0 });
    state.checks++; if (low) state.tracked++;
    return Object.assign(objects.filter(o => o.score >= minScore || (faint && o.label === 'person' && o.score >= faint)).map(o => (o.score < minScore ? { ...o, faint: true } : o)), { aspect: objects.aspect, width: objects.width, height: objects.height, gray: objects.gray });
  });
  if (state.status !== 'ready' || !pool.length) return Promise.reject(new Error('The person check is not running'));
  if ((cash || scene) && state.cash !== 'ready') return Promise.reject(new Error(cash ? 'The cash watch is not ready' : 'The picture model is not ready'));
  if (plates && state.plates !== 'ready') return Promise.reject(new Error('The plate reader is not ready'));
  const slot = pool[pickThread(pool.map(x => x.loading ? Infinity : x.queued), queueLimit(low, !!cash))];
  if (!slot) { if (low) state.busy++; else state.failed++; return Promise.reject(new Error('The person check is busy')); }
  return new Promise((resolve, reject) => {
    const id = ++seq, ab = jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.length);
    const timer = setTimeout(() => {
      waiting.delete(id); state.failed++; reject(new Error(`The person check did not answer within ${TIMEOUT_MS / 1000} s`));
      if (++slot.late >= LATE_LIMIT && pool.includes(slot)) fail(`The person check stopped answering (${LATE_LIMIT} pictures in a row)`);
    }, TIMEOUT_MS);
    if (hands) ensureModels('goods'); // asked for once; meanwhile the pass is made without them
    const zoomHands = !slot.queued ? hands : null;
    waiting.set(id, { resolve, reject, timer, low, slot }); slot.queued++;
    slot.w.postMessage({ id, jpeg: ab, minScore, region, want, pose, hands: zoomHands, people, still, cash, scene, plates, faint, health }, [ab]);
  });
}
function onMessage(slot, m) {
  if (m.id === undefined) return;
  slot.queued = Math.max(0, slot.queued - 1); slot.late = 0;
  const job = waiting.get(m.id); if (!job) return; // answered after its time ran out
  waiting.delete(m.id); clearTimeout(job.timer);
  if (job.load) { slot.loading = false; if (m.error) job.reject(new Error(m.error)); else job.resolve(); return; }
  if (m.error) { state.failed++; job.reject(new Error(m.error)); return; }
  // A cash picture is counted on its own (cashRuns, cashMs): it is no check of the person check's. So are a scene
  // picture (sceneRuns, sceneMs) and a plate picture (plateRuns, plateMs).
  if (m.cash) { state.cashRuns++; state.cashMs = ease(state.cashMs, m.ms); job.resolve(Object.assign(m.objects, { aspect: m.width / m.height, width: m.width, height: m.height, cash: m.cash, ms: m.ms })); return; }
  if (m.scene) { state.sceneRuns++; state.sceneMs = ease(state.sceneMs, m.ms); job.resolve(Object.assign(m.objects, { scene: m.scene, ms: m.ms })); return; }
  if (m.plates) { state.plateRuns++; state.plateMs = ease(state.plateMs, m.ms); job.resolve(Object.assign(m.objects, { plates: m.plates, ms: m.ms, width: m.width, height: m.height })); return; }
  if (m.health) { state.healthRuns++; state.healthMs = ease(state.healthMs, m.ms); job.resolve(Object.assign(m.objects, { health: m.health, ms: m.ms, width: m.width, height: m.height })); return; }
  state.checks++; if (job.low) state.tracked++; state.avgMs = ease(state.avgMs, m.ms);
  if (m.poses) { state.poses += m.poses; state.poseMs = ease(state.poseMs, m.poseMs); }
  if (m.hands) { state.hands += m.hands; state.handsMs = ease(state.handsMs, m.handsMs); }
  job.resolve(Object.assign(m.objects, { aspect: m.width / m.height, width: m.width, height: m.height, gray: m.gray }));
}

// Ends a thread: it finishes its picture, frees the model and ends (detector-worker.js); terminate() is only the
// fallback for one that has not ended 15 s later (it crashes the process while the model runs).
function retire(w) { if (!w) return; try { w.postMessage({ type: 'close' }); } catch {} setTimeout(() => w.terminate(), 15000).unref(); }
// Ends every thread and answers the pictures still waiting with msg.
function stopPool(msg) {
  const was = pool; pool = [];
  for (const slot of was) retire(slot.w);
  for (const [id, job] of waiting) { clearTimeout(job.timer); job.reject(new Error(msg)); waiting.delete(id); }
  for (const kind of Object.keys(EXTRA)) if (state[kind] === 'ready') state[kind] = 'off'; // new threads are given the models again
}
// One thread failing ends them all: they start anew together RETRY_MS later (wantDetector).
function fail(msg) {
  state.status = 'error'; state.error = msg; state.errorAt = Date.now(); console.warn('[check]', msg);
  stopPool(msg);
}
// A detector thread with its models (workerData: detector-worker.js), once it is ready: { w, pose: whether the pose
// model loaded }. One that does not start is ended.
async function spawn(workerData) {
  const w = new Worker(new URL('./detector-worker.js', import.meta.url), { workerData: { cache: engineCache(), ...workerData } });
  try {
    return await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`The person check did not start within ${LOAD_MS / 1000} s`)), LOAD_MS);
      w.once('message', m => { clearTimeout(t); if (m.type !== 'ready') return reject(new Error(m.error || 'The person check did not start')); resolve({ w, pose: !!m.pose }); });
      w.once('error', e => { clearTimeout(t); reject(e); });
    });
  } catch (e) { retire(w); throw e; }
}
// One thread with the models, ready for pictures; its messages and failures count only while it is in the running pool.
async function startThread(model, pose, threads) {
  const { w, pose: posed } = await spawn({ model, pose, threads });
  const slot = { w, queued: 0, late: 0, pose: posed };
  w.on('message', m => onMessage(slot, m));
  w.on('error', e => { if (pool.includes(slot)) fail(e.message); });
  w.on('exit', () => { if (pool.includes(slot)) fail('The person check stopped unexpectedly'); });
  return slot;
}
function start() {
  starting = (async () => {
    try {
      state.status = 'starting'; state.error = ''; state.pose = 'off';
      const model = await ensureModel(MODELS.person, () => { state.status = 'downloading'; });
      const pose = await ensureModel(MODELS.pose, () => { state.status = 'downloading'; }).catch(e => { state.pose = e.message; console.warn('[check]', e.message); return null; });
      const l = layout(), made = await Promise.allSettled(Array.from({ length: l.workers }, () => startThread(model, pose, l.threads)));
      const bad = made.find(r => r.status === 'rejected');
      if (bad) { for (const r of made) if (r.value) retire(r.value.w); throw bad.reason; }
      pool = made.map(r => r.value); state.status = 'ready';
      if (pose) state.pose = pool.every(x => x.pose) ? 'ready' : 'the pose model did not load';
      console.log(`[check] Person check ready (YOLOX-S on the server, ${pool.length} thread${pool.length === 1 ? '' : 's'} of ${l.threads} processor thread${l.threads === 1 ? '' : 's'}${l.tuned ? ' as tuned' : ''}${state.pose === 'ready' ? ', with the pose model' : ''}).`);
    } catch (e) { fail(e.message); }
    finally { starting = null; }
  })();
}

// From the analyzer's reconcile (every 5 s): on = a camera needs the person check now. Starts it (again a minute
// after an error), or ends it once no camera has needed it for IDLE_STOP_MS.
export function wantDetector(on) {
  if (standIn || tuning) return;
  const now = Date.now();
  if (on) {
    wantedAt = now;
    if (!pool.length && !starting && (state.status !== 'error' || now - state.errorAt > RETRY_MS)) start();
  } else if (pool.length && !pool.some(x => x.queued) && now - wantedAt > IDLE_STOP_MS) {
    stopPool('The person check was stopped');
    state.status = 'off'; state.pose = 'off';
  }
}

// The detector for /api/status: status (off, downloading, starting, ready, error), its last error, and since the
// server started the pictures checked, the checks that failed (busy, late, an error) and the time one takes (ms), and
// the tracker's and the plate watch's pictures among them (tracked) and the low-priority ones refused while the
// detector was busy (busy); the pose model (pose: 'off', 'ready' or why it is missing), the people it looked at
// (poses) and its time a picture (poseMs); the hands pass's regions (hands), their time a picture (handsMs) and its
// models (goods: as cash); the cash watch's models (cash: 'off', 'downloading', 'ready' or why they are missing), its
// pictures (cashRuns) and the time one takes (cashMs); the scene pictures (sceneRuns) and the time one takes
// (sceneMs); the plate reader's models (plates: as cash), its pictures (plateRuns) and the time one takes (plateMs);
// and the threads running (threads).
export const detectorStatus = () => ({ threads: pool.length, status: standIn ? 'ready' : tuning ? 'tuning' : state.status, error: state.error, checks: state.checks, failed: state.failed, avgMs: state.avgMs, tracked: state.tracked, busy: state.busy, pose: standIn ? 'ready' : state.pose, poses: state.poses, poseMs: state.poseMs, hands: state.hands, handsMs: state.handsMs, goods: standIn ? 'ready' : state.goods, cash: standIn ? 'ready' : state.cash, cashRuns: state.cashRuns, cashMs: state.cashMs, sceneRuns: state.sceneRuns, sceneMs: state.sceneMs, plates: standIn ? 'ready' : state.plates, plateRuns: state.plateRuns, plateMs: state.plateMs });

// ---------- the CPU tuning and the detection status (README "Detection engine") ----------
const BENCH_MS = 3000;
// The person check's model in `workers` threads of `threads` processor threads each, all running at once for BENCH_MS
// (tuning.js): { perSecond: pictures checked a second in all, ms: the time one took (the median) }.
export async function benchmark(threads, workers) {
  const model = await ensureModel(MODELS.person), made = [];
  try {
    for (let i = 0; i < workers; i++) made.push((await spawn({ model, pose: null, threads })).w);
    const at = Date.now() + 1000, times = await Promise.all(made.map(w => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('The measurement did not end')), BENCH_MS + 60e3);
      w.on('message', m => { if (m.id === 'bench') { clearTimeout(t); m.error ? reject(new Error(m.error)) : resolve(m.bench); } });
      w.postMessage({ id: 'bench', bench: BENCH_MS, at });
    })));
    const all = times.flat().sort((a, b) => a - b);
    return { perSecond: Math.round(all.length / (BENCH_MS / 1000) * 10) / 10, ms: Math.round(all[Math.floor(all.length / 2)] || 0) };
  } finally { for (const w of made) retire(w); }
}
// Measures this server's best layout (tuning.js) and saves it; the person check stops meanwhile and starts again
// with it once a camera needs it. again: false keeps a layout measured before on this processor (kept: true).
// Rejects while it runs already.
export async function retune({ again = true } = {}) {
  if (standIn) throw new Error('No detector to tune');
  if (tuning) throw new Error('The detector is being tuned already');
  const before = !again && savedTuning();
  if (before) return { ...before, kept: true };
  tuning = (async () => {
    try {
      if (starting) await starting.catch(() => {});
      stopPool('The detector is being tuned');
      state.status = 'off'; state.pose = 'off';
      const t = await tune(benchmark);
      console.log(`[check] Tuned: ${t.workers} detector thread${t.workers === 1 ? '' : 's'} of ${t.threads} processor thread${t.threads === 1 ? '' : 's'}, ${t.perSecond} pictures a second, ${t.ms} ms a picture (${t.cpu}, ${t.cores} cores).`);
      return t;
    } finally { tuning = null; }
  })();
  return tuning;
}
// A package's version, from its own package.json.
const version = name => { try { return JSON.parse(fs.readFileSync(new URL(`../node_modules/${name}/package.json`, import.meta.url), 'utf8')).version; } catch { return ''; } };
// FFmpeg's version: asked once, at the first status (until it answers, none).
let ffmpegSeen = null;
const ffmpegVersion = () => {
  if (ffmpegSeen === null) { ffmpegSeen = ''; execFile(FFMPEG, ['-hide_banner', '-version'], { timeout: 10e3, windowsHide: true }, (e, out) => { ffmpegSeen = e ? '?' : /version (\S+)/.exec(out)?.[1] || '?'; }); }
  return ffmpegSeen;
};
// What this server detects with (Admin Panel → System, and a site server's card on Admin Panel → Site servers): the
// engine and its version, OpenCV's, FFmpeg's, the tracker, the model files, the processor and the layout it runs (as
// tuned, or by its cores), and the detector's state.
export function engineStatus() {
  const l = layout(), t = savedTuning(), p = processor();
  return {
    engine: `OpenVINO ${version('openvino-node')}`, opencv: `OpenCV ${version('@techstark/opencv-js').replace(/-.*$/, '')}`, ffmpeg: `FFmpeg ${ffmpegVersion()}`.trim(), tracker: 'ByteTrack',
    models: modelFiles(), cpu: p.cpu, cores: p.cores, threads: l.threads, workers: l.workers, running: pool.length,
    tuned: t ? { at: t.at, perSecond: t.perSecond, ms: t.ms } : null, tuning: !!tuning, status: detectorStatus().status
  };
}
