// The person check's detector (analyzer.js, stage 1b): tells whether anyone (or a vehicle) is in a picture, on the
// server, so the vision AI is not paid to look at a movement with nobody in it. The person tracker (people.js) uses it
// too, at a lower priority: its pictures are taken only while the detector has little else to do (LOW_QUEUE), so
// the check never waits behind them and the detector never uses more than its own two cores. YOLOX-S (OpenCV Zoo, Apache-2.0,
// 36 MB, downloaded once: models.js) on one worker thread (detector-worker.js) with two cores, about a quarter of a
// second a picture (measured 200-260 ms for a 768-wide frame, JPEG decoding included). Needs no AI key and sends
// nothing out. The analyzer starts it while a camera needs it (wantDetector, from its reconcile) and it stops a
// minute after none does. Anything that goes wrong (not started yet, too busy, no answer in time, a crash) makes
// detect reject, and the analyzer then looks at the camera exactly as it would without the check.
import { Worker } from 'node:worker_threads';
import { ZOO, ensureModel } from './models.js';

const MODEL = { file: 'object_detection_yolox_2022nov.onnx', url: `${ZOO}/object_detection_yolox/object_detection_yolox_2022nov.onnx`, sha256: 'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063' };
const THREADS = 2;          // the model's threads (intraOpNumThreads): the model alone took 115-146 ms a picture with 2, 211-226 ms with 1
const TIMEOUT_MS = 4000;    // a picture not checked by then is not checked (the analyzer looks as it would without)
const MAX_QUEUE = 6;        // pictures given to the thread and not answered yet; more are refused at once
const IDLE_STOP_MS = 60e3;  // no camera has needed it for this long: the thread ends and frees the model's memory
const RETRY_MS = 60e3;      // after an error (a failed download, a crash) it starts again this long after

const LOW_QUEUE = 2;        // a low-priority picture (the tracker's) is refused while this many are waiting already
const LATE_LIMIT = 3;        // this many pictures in a row not answered in time: the thread is ended and started anew
// checks: pictures answered (the check's and the tracker's), tracked: the tracker's among them, busy: the tracker's
// refused because the detector had enough to do.
const state = { status: 'off', error: '', errorAt: 0, checks: 0, failed: 0, avgMs: 0, tracked: 0, busy: 0 };
let worker = null, starting = null, seq = 0, queued = 0, wantedAt = 0, late = 0, standIn = null;
const waiting = new Map(); // id -> { resolve, reject, timer }

// Tests: a stand-in for the model, fn(jpeg, { region, want }) -> objects (or a promise of them); null puts the model back.
export function useDetector(fn) { standIn = fn; }
export const detectorReady = () => !!standIn || state.status === 'ready';

// The objects in a JPEG of at least minScore: [{ label, score, box: [x, y, w, h] as fractions, zoomed? }]
// (detector-worker.js), with the picture's width / height as the list's `aspect` (the model's answers; a stand-in's
// have none). region, want: the zoomed pass (detector-worker.js). low: the tracker's picture, refused at once while
// LOW_QUEUE pictures are waiting.
export function detect(jpeg, minScore, { region = null, want = null, low = false } = {}) {
  if (standIn) return Promise.resolve().then(() => standIn(jpeg, { region, want })).then(objects => { state.checks++; if (low) state.tracked++; return objects.filter(o => o.score >= minScore); });
  if (state.status !== 'ready' || !worker) return Promise.reject(new Error('The person check is not running'));
  if (low && queued >= LOW_QUEUE) { state.busy++; return Promise.reject(new Error('The person check is busy')); }
  if (queued >= MAX_QUEUE) { state.failed++; return Promise.reject(new Error('The person check is busy')); }
  return new Promise((resolve, reject) => {
    const id = ++seq, ab = jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.length);
    const timer = setTimeout(() => {
      waiting.delete(id); state.failed++; reject(new Error(`The person check did not answer within ${TIMEOUT_MS / 1000} s`));
      if (++late >= LATE_LIMIT) fail(`The person check stopped answering (${LATE_LIMIT} pictures in a row)`);
    }, TIMEOUT_MS);
    waiting.set(id, { resolve, reject, timer, low }); queued++;
    worker.postMessage({ id, jpeg: ab, minScore, region, want }, [ab]);
  });
}
function onMessage(m) {
  if (m.id === undefined) return;
  queued = Math.max(0, queued - 1); late = 0;
  const job = waiting.get(m.id); if (!job) return; // answered after its time ran out
  waiting.delete(m.id); clearTimeout(job.timer);
  if (m.error) { state.failed++; job.reject(new Error(m.error)); return; }
  state.checks++; if (job.low) state.tracked++; state.avgMs = state.avgMs ? Math.round(state.avgMs * 0.9 + m.ms * 0.1) : m.ms;
  job.resolve(Object.assign(m.objects, { aspect: m.width / m.height }));
}

// Ends a thread: it finishes its picture, frees the model and ends (detector-worker.js); terminate() is only the
// fallback for one that has not ended 15 s later (it crashes the process while the model runs).
function retire(w) { if (!w) return; try { w.postMessage({ type: 'close' }); } catch {} setTimeout(() => w.terminate(), 15000).unref(); }
function dropWaiting(msg) {
  for (const [id, job] of waiting) { clearTimeout(job.timer); job.reject(new Error(msg)); waiting.delete(id); }
  queued = 0;
}
function fail(msg) {
  state.status = 'error'; state.error = msg; state.errorAt = Date.now(); console.warn('[check]', msg);
  const w = worker; worker = null; retire(w); dropWaiting(msg);
}
function start() {
  starting = (async () => {
    let w = null;
    try {
      state.status = 'starting'; state.error = '';
      const model = await ensureModel(MODEL, () => { state.status = 'downloading'; });
      w = new Worker(new URL('./detector-worker.js', import.meta.url), { workerData: { model, threads: THREADS } });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('The person check did not start within 60 s')), 60000);
        w.once('message', m => { clearTimeout(t); m.type === 'ready' ? resolve() : reject(new Error(m.error || 'The person check did not start')); });
        w.once('error', e => { clearTimeout(t); reject(e); });
      });
      w.on('message', onMessage);
      w.on('error', e => { if (worker === w) fail(e.message); });
      w.on('exit', () => { if (worker === w) fail('The person check stopped unexpectedly'); });
      worker = w; late = 0; state.status = 'ready';
      console.log('[check] Person check ready (YOLOX-S on the server).');
    } catch (e) { retire(w); fail(e.message); }
    finally { starting = null; }
  })();
}

// From the analyzer's reconcile (every 5 s): on = a camera needs the person check now. Starts it (again a minute
// after an error), or ends it once no camera has needed it for IDLE_STOP_MS.
export function wantDetector(on) {
  if (standIn) return;
  const now = Date.now();
  if (on) {
    wantedAt = now;
    if (!worker && !starting && (state.status !== 'error' || now - state.errorAt > RETRY_MS)) start();
  } else if (worker && !queued && now - wantedAt > IDLE_STOP_MS) {
    const w = worker; worker = null; retire(w); dropWaiting('The person check was stopped');
    state.status = 'off';
  }
}

// The detector for /api/status: status (off, downloading, starting, ready, error), its last error, and since the
// server started the pictures checked, the checks that failed (busy, late, an error) and the time one takes (ms),
// and the tracker's pictures among them (tracked) and those refused while the detector was busy (busy).
export const detectorStatus = () => ({ status: standIn ? 'ready' : state.status, error: state.error, checks: state.checks, failed: state.failed, avgMs: state.avgMs, tracked: state.tracked, busy: state.busy });
