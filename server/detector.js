// The person check's detector (analyzer.js, stage 1b): tells whether anyone (or a vehicle) is in a picture, on the
// server, so the vision AI is not paid to look at a movement with nobody in it. The person tracker (people.js) uses it
// too, at a lower priority: its pictures are taken only while the detector has little else to do (LOW_QUEUE), so
// the check never waits behind them and the detector never uses more than its own two cores. YOLOX-S (OpenCV Zoo, Apache-2.0,
// 36 MB, downloaded once: models.js) on one worker thread (detector-worker.js) with two cores, about a quarter of a
// second a picture (measured 200-260 ms for a 768-wide frame, JPEG decoding included). Needs no AI key and sends
// nothing out. The analyzer starts it while a camera needs it (wantDetector, from its reconcile) and it stops a
// minute after none does. Anything that goes wrong (not started yet, too busy, no answer in time, a crash) makes
// detect reject, and the analyzer then looks at the camera exactly as it would without the check.
// The same thread holds the pose model (MediaPipe BlazePose, OpenCV Zoo, Apache-2.0, 5.6 MB, about 6 ms a person):
// the tracker's pictures on a camera a theft rule watches ask for the people's poses too (detect's pose), for the
// concealment gesture (people.js arms). When its download fails the person check runs without it, and tries again
// at its next start. Those pictures also ask for the hands pass (detect's hands: the items in people's hands,
// people.js followItems), made only while the detector has nothing else waiting: it never delays the check, and on
// a busy detector the tracker follows the items the whole picture shows.
// The cash watch (cash-watch.js) uses the thread too, at the same low priority, with two models of its own that are
// downloaded when a camera first needs them (detect's cash; cashState): a palm detector for the hands (MediaPipe, OpenCV
// Zoo, Apache-2.0, 3.9 MB, about 6 ms a tile) and a picture model that tells bank notes from what else a hand holds
// (CLIP ViT-B/16's picture half, OpenAI, MIT, 87 MB, about 70 ms a cut: detector-worker.js). The scene cues of a site
// whose AI looks on cues use that picture model too (detect's scene; analyzer.js watchScene), at the same low priority.
import { Worker } from 'node:worker_threads';
import { ZOO, ensureModel } from './models.js';

const MODEL = { file: 'object_detection_yolox_2022nov.onnx', url: `${ZOO}/object_detection_yolox/object_detection_yolox_2022nov.onnx`, sha256: 'c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063' };
const POSE_MODEL = { file: 'pose_estimation_mediapipe_2023mar.onnx', url: `${ZOO}/pose_estimation_mediapipe/pose_estimation_mediapipe_2023mar.onnx`, sha256: '9d89c599319a18fb7d2e28451a883476164543182bafca5f09eb2cf767ed2f3f' };
const PALM_MODEL = { file: 'palm_detection_mediapipe_2023feb.onnx', url: `${ZOO}/palm_detection_mediapipe/palm_detection_mediapipe_2023feb.onnx`, sha256: '78ff51c38496b7fc8b8ebdb6cc8c1abb02fa6c38427c6848254cdaba57fcce7c' };
const CLIP_MODEL = { file: 'clip_vit_base_patch16_vision_q8.onnx', url: 'https://huggingface.co/Xenova/clip-vit-base-patch16/resolve/342fdf2f67aded64d138ff074745fb4a5d2bba5f/onnx/vision_model_quantized.onnx', sha256: '44eece4fe5fe4e0359a88268a327adf758633a1aade3917690b952bef1501f96' };
const THREADS = 2;          // the model's threads (intraOpNumThreads): the model alone took 115-146 ms a picture with 2, 211-226 ms with 1
const TIMEOUT_MS = 4000;    // a picture not checked by then is not checked (the analyzer looks as it would without)
const MAX_QUEUE = 6;        // pictures given to the thread and not answered yet; more are refused at once
const IDLE_STOP_MS = 60e3;  // no camera has needed it for this long: the thread ends and frees the model's memory
const RETRY_MS = 60e3;      // after an error (a failed download, a crash) it starts again this long after

const LOW_QUEUE = 2;        // a low-priority picture (the tracker's) is refused while this many are waiting already
const LATE_LIMIT = 3;        // this many pictures in a row not answered in time: the thread is ended and started anew
// checks: pictures answered (the check's and the tracker's), tracked: the tracker's among them, busy: the tracker's
// refused because the detector had enough to do; pose: the pose model ('off' until the thread starts, 'ready', or
// why it is missing), poses: the people it looked at, poseMs: the time that took a picture (on average); hands: the
// hands pass's regions looked at, handsMs: their time a picture that had any (on average); cash: the cash watch's
// models ('off' until a camera needs them, 'downloading', 'ready', or why they are missing), cashRuns: its pictures,
// cashMs: the time one takes (on average); sceneRuns, sceneMs: the same for the scene pictures.
const state = { status: 'off', error: '', errorAt: 0, checks: 0, failed: 0, avgMs: 0, tracked: 0, busy: 0, pose: 'off', poses: 0, poseMs: 0, hands: 0, handsMs: 0, cash: 'off', cashAt: 0, cashRuns: 0, cashMs: 0, sceneRuns: 0, sceneMs: 0 };
let worker = null, starting = null, seq = 0, queued = 0, wantedAt = 0, late = 0, standIn = null;
const waiting = new Map(); // id -> { resolve, reject, timer }

// Tests: a stand-in for the model, fn(jpeg, { region, want, pose, hands, people, cash, scene }) -> objects (or a promise
// of them; for a cash picture a list with its `cash`: { hands, cells }, for a scene picture one with its `scene`);
// null puts the model back.
export function useDetector(fn) { standIn = fn; }
// The cash watch's models: downloaded once a camera needs them (cash-watch.js asks: cashReady), then given to
// the thread, which loads them at its first cash picture. A failed download is tried again RETRY_MS later.
function ensureCash() {
  if (state.cash === 'ready' || state.cash === 'downloading' || (state.cash !== 'off' && Date.now() - state.cashAt < RETRY_MS)) return;
  const w = worker; state.cash = 'downloading';
  Promise.all([ensureModel(PALM_MODEL), ensureModel(CLIP_MODEL)]).then(([palm, clip]) => {
    if (worker !== w) { state.cash = 'off'; return; } // the thread was ended meanwhile: the next picture asks again
    w.postMessage({ type: 'cashModels', palm, clip }); state.cash = 'ready';
    console.log('[check] Cash watch ready (palm detector and bank note model on the server).');
  }, e => { state.cash = e.message; state.cashAt = Date.now(); console.warn('[check]', e.message); });
}
// Whether the cash watch can be given pictures now (asks for its models when it cannot yet). The same answers for the
// scene pictures: their picture model is one of the two.
export function cashReady() {
  if (standIn) return true;
  if (state.status !== 'ready' || !worker) return false;
  ensureCash();
  return state.cash === 'ready';
}
export const detectorReady = () => !!standIn || state.status === 'ready';

// The objects in a JPEG of at least minScore: [{ label, score, box: [x, y, w, h] as fractions, zoomed? }]
// (detector-worker.js), with the picture's width / height as the list's `aspect` (the model's answers; a stand-in's
// have none). region, want: the zoomed pass (detector-worker.js). low: the tracker's picture, refused at once while
// LOW_QUEUE pictures are waiting. pose: the people's poses too (detector-worker.js), when the pose model is there;
// hands: with them, the labels the hands pass keeps (detector-worker.js), dropped while any picture is waiting.
// people: the people's boxes in this picture, already found (a sharper cut of them: analyzer.js sharpPoses): the
// model does not look for objects, only the poses and the hands pass are made. The list also carries the picture's
// width and height in pixels. cash: the cash watch's picture instead ({ score, cells, all, people }: detector-worker.js;
// after cashReady()): the list is empty and carries `cash`: { hands, cells }, and `ms`, the time it took. scene: a
// scene picture instead ({ names, people }: detector-worker.js; after cashReady()): the list is empty and carries
// `scene`: { <name>: [{ box, score, like }] }.
export function detect(jpeg, minScore, { region = null, want = null, low = false, pose = false, hands = null, people = null, cash = null, scene = null } = {}) {
  if (standIn) return Promise.resolve().then(() => standIn(jpeg, { region, want, pose, hands, people, cash, scene })).then(objects => { if (objects.cash || objects.scene || scene) return Object.assign([], { cash: objects.cash, scene: objects.scene, ms: 0 }); state.checks++; if (low) state.tracked++; return objects.filter(o => o.score >= minScore); });
  if (state.status !== 'ready' || !worker) return Promise.reject(new Error('The person check is not running'));
  if ((cash || scene) && state.cash !== 'ready') return Promise.reject(new Error(cash ? 'The cash watch is not ready' : 'The picture model is not ready'));
  if (low && queued >= LOW_QUEUE) { state.busy++; return Promise.reject(new Error('The person check is busy')); }
  if (queued >= MAX_QUEUE) { state.failed++; return Promise.reject(new Error('The person check is busy')); }
  return new Promise((resolve, reject) => {
    const id = ++seq, ab = jpeg.buffer.slice(jpeg.byteOffset, jpeg.byteOffset + jpeg.length);
    const timer = setTimeout(() => {
      waiting.delete(id); state.failed++; reject(new Error(`The person check did not answer within ${TIMEOUT_MS / 1000} s`));
      if (++late >= LATE_LIMIT) fail(`The person check stopped answering (${LATE_LIMIT} pictures in a row)`);
    }, TIMEOUT_MS);
    const zoomHands = pose && hands?.length && !queued ? hands : null;
    waiting.set(id, { resolve, reject, timer, low }); queued++;
    worker.postMessage({ id, jpeg: ab, minScore, region, want, pose, hands: zoomHands, people, cash, scene }, [ab]);
  });
}
function onMessage(m) {
  if (m.id === undefined) return;
  queued = Math.max(0, queued - 1); late = 0;
  const job = waiting.get(m.id); if (!job) return; // answered after its time ran out
  waiting.delete(m.id); clearTimeout(job.timer);
  if (m.error) { state.failed++; job.reject(new Error(m.error)); return; }
  // A cash picture is counted on its own (cashRuns, cashMs): it is no check of the person check's. So is a scene
  // picture (sceneRuns, sceneMs).
  if (m.cash) { state.cashRuns++; state.cashMs = state.cashMs ? Math.round(state.cashMs * 0.9 + m.ms * 0.1) : m.ms; job.resolve(Object.assign(m.objects, { aspect: m.width / m.height, width: m.width, height: m.height, cash: m.cash, ms: m.ms })); return; }
  if (m.scene) { state.sceneRuns++; state.sceneMs = state.sceneMs ? Math.round(state.sceneMs * 0.9 + m.ms * 0.1) : m.ms; job.resolve(Object.assign(m.objects, { scene: m.scene, ms: m.ms })); return; }
  state.checks++; if (job.low) state.tracked++; state.avgMs = state.avgMs ? Math.round(state.avgMs * 0.9 + m.ms * 0.1) : m.ms;
  if (m.poses) { state.poses += m.poses; state.poseMs = state.poseMs ? Math.round(state.poseMs * 0.9 + m.poseMs * 0.1) : m.poseMs; }
  if (m.hands) { state.hands += m.hands; state.handsMs = state.handsMs ? Math.round(state.handsMs * 0.9 + m.handsMs * 0.1) : m.handsMs; }
  job.resolve(Object.assign(m.objects, { aspect: m.width / m.height, width: m.width, height: m.height }));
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
  if (state.cash === 'ready') state.cash = 'off'; // a new thread is given the models again
}
function start() {
  starting = (async () => {
    let w = null;
    try {
      state.status = 'starting'; state.error = ''; state.pose = 'off';
      const model = await ensureModel(MODEL, () => { state.status = 'downloading'; });
      const pose = await ensureModel(POSE_MODEL, () => { state.status = 'downloading'; }).catch(e => { state.pose = e.message; console.warn('[check]', e.message); return null; });
      w = new Worker(new URL('./detector-worker.js', import.meta.url), { workerData: { model, pose, threads: THREADS } });
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('The person check did not start within 60 s')), 60000);
        w.once('message', m => { clearTimeout(t); if (m.type !== 'ready') return reject(new Error(m.error || 'The person check did not start')); if (pose && !m.pose) state.pose = 'the pose model did not load'; resolve(); });
        w.once('error', e => { clearTimeout(t); reject(e); });
      });
      w.on('message', onMessage);
      w.on('error', e => { if (worker === w) fail(e.message); });
      w.on('exit', () => { if (worker === w) fail('The person check stopped unexpectedly'); });
      worker = w; late = 0; state.status = 'ready'; if (pose && state.pose !== 'the pose model did not load') state.pose = 'ready';
      console.log(`[check] Person check ready (YOLOX-S on the server${state.pose === 'ready' ? ', with the pose model' : ''}).`);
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
    state.status = 'off'; state.pose = 'off'; if (state.cash === 'ready') state.cash = 'off';
  }
}

// The detector for /api/status: status (off, downloading, starting, ready, error), its last error, and since the
// server started the pictures checked, the checks that failed (busy, late, an error) and the time one takes (ms),
// and the tracker's pictures among them (tracked) and those refused while the detector was busy (busy); the pose
// model (pose: 'off', 'ready' or why it is missing), the people it looked at (poses) and its time a picture (poseMs);
// the hands pass's regions (hands) and their time a picture (handsMs); the cash watch's models (cash: 'off',
// 'downloading', 'ready' or why they are missing), its pictures (cashRuns) and the time one takes (cashMs); the scene
// pictures (sceneRuns) and the time one takes (sceneMs).
export const detectorStatus = () => ({ status: standIn ? 'ready' : state.status, error: state.error, checks: state.checks, failed: state.failed, avgMs: state.avgMs, tracked: state.tracked, busy: state.busy, pose: standIn ? 'ready' : state.pose, poses: state.poses, poseMs: state.poseMs, hands: state.hands, handsMs: state.handsMs, cash: standIn ? 'ready' : state.cash, cashRuns: state.cashRuns, cashMs: state.cashMs, sceneRuns: state.sceneRuns, sceneMs: state.sceneMs });
