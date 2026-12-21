// Face recognition. Runs locally (no AI key, no per-frame cost, faces never leave the server):
// 1. Each watched camera's 'face' stream (stream.js) gives about one frame per second.
// 2. A pool of face-worker.js threads finds the faces in it and turns each into a signature (512 numbers). Each
//    camera always goes to the same thread (its motion check needs the previous frame).
// 3. Here every signature is compared with the people already seen: a close enough match is the same person
//    (a new sighting); a face where one was on the camera's last frames is that person (tracks); otherwise a clear face
//    starts a new unknown person. All of them are listed on the Faces page, a page at a time; a person's page lists
//    the people who look most like them (similarPeople), to merge by hand. Nothing is merged automatically: in
//    1.0.54-1.0.55 automatic merges chained different people into one entry (restoreBeforeMerges).
// 4. A person on the watchlist raises a critical alert (with the frame) the moment they are recognized again,
//    sent like every other alert (browser, webhook, Telegram).
// 5. Anyone the operator named (a name, a group such as Employee, the watchlist) is told to the person tracker
//    (people.js knownFace), which names the person it follows there in the AI's prompt: staff at work is not theft.
// Each site is independent: a person belongs to one site (person.siteId) and is matched only against faces seen or
// enrolled in that site, by that site's face settings (db.js siteSettings). Only the worker threads are shared.
// The face models are InsightFace's: its SCRFD face detector and its ArcFace recognizer (face-worker.js), downloaded
// once into the storage folder's models/ (models.js). They replaced the OpenCV Zoo's YuNet and SFace on 2026-12-21:
// a signature of the old model says nothing to the new one, so the people saved until then get new signatures from
// their saved face pictures, once (remakeSignatures).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { db, faceDb, saveFaces, saveDb, audit, siteSettings, camOn } from './db.js';
import { FACES_DIR, FRAMES_DIR, STORAGE_DIR, DATA_DIR, FACE_DAYS } from './config.js'; // the folders are live: they follow a storage move, so read them at call time
import { follow } from './stream.js';
import { broadcast, notifyAlert } from './events.js';
import { saveFrame, makeAlert } from './alerts.js';
import { writeFileAtomic, removeStored } from './storage.js';
import { MODELS, ensureModel, engineCache, dropRetiredModels } from './models.js';
import { knownFace } from './people.js';

const MAX_TEMPLATES = 12;   // signatures kept per person (different angles and light)
const NEW_TEMPLATE_BELOW = 0.8; // a recognized face this different from what we have is worth keeping
const MAX_SIGHTINGS = 300;
const QUALITY_MARGIN = 0.1; // a new person or a new signature needs this much more detector confidence
const MIN_FRONTAL = 0.4;    // ...and a face turned no further than this from the camera (face-worker.js faceShape)
// The same face from one frame to the next (tracks): a face about where one was on the same camera's last frames
// (within TRACK_FRAMES frame intervals, at least TRACK_MIN_MS, as the workers do not always keep up with the frame
// rate; frames the worker skipped because nothing moved keep the faces where they were) is that person at a similarity of TRACK_MIN_SIM, below what a match needs: the face turned or blurred, the
// person did not change. Such a face is a sighting only: it never becomes one of the person's signatures, so a wrong
// track cannot change who they look like. On MOBIL's 2,331 entries (2026-12-18) 63% of the pairs of entries of one
// person were made on one camera within 10 s of each other or at the same time.
const TRACK_FRAMES = 2.5, TRACK_MIN_MS = 2500, TRACK_MIN_SIM = 0.2;
// How blurred a face picture is (face-worker.js blurOf, 0 sharp to 1). Measured on MOBIL's 2,331 face pictures
// (2026-12-18): above BLUR_MAX (the blurriest quarter) faces are smeared by motion or zoomed up from a few pixels, and
// 3 in 4 of them were people never seen again: such a face never starts a new person or becomes a signature (good).
// In picture choice (quality) a face counts in full up to BLUR_CLEAR and a fifth at BLUR_MAX and over.
const BLUR_CLEAR = 0.6, BLUR_MAX = 0.72;

const state = { status: 'off', error: '', errorAt: 0, startedAt: 0 };
// What the engine did for each site since the server started (the Faces page's status line is one site's: a site set
// up a minute ago showed the frames and faces of the others): siteId -> { frames, skipped, detections, lastFaceAt }.
const counts = new Map();
const countOf = siteId => counts.get(siteId) || counts.set(siteId, { frames: 0, skipped: 0, detections: 0, lastFaceAt: 0 }).get(siteId);
// Worker threads. One frame costs about 100-250 ms of one core (JPEG decode and image work in JavaScript; the models
// themselves take about 30 ms), so 13 cameras at 1 fps need 2-3 threads.
let pool = [], starting = null, seq = 0, lastWork = 0;   // pool: [{ w, ready, busy }]
// One pool for the whole server: the largest "workers" any site asks for, else automatic.
const poolSize = () => Math.min(8, Math.max(0, ...db.sites.map(s => siteSettings(s.id).faces.workers || 0)) || Math.max(1, Math.min(4, Math.round(os.availableParallelism() / 4))));
const facesOf = cam => siteSettings(cam.siteId).faces;
const assigned = new Map();       // camId -> pool index
let nextSlot = 0;
const pendingFrames = new Map();  // camId -> latest unprocessed JPEG (older ones are dropped)
const jobs = [];                  // uploaded photos, processed before camera frames
const inFlight = new Map();       // job id -> { camId, jpeg, t, resolve, reject }
const follows = new Map();        // camId -> unsubscribe
const camInfo = new Map();        // camId -> { w, h, faces, at }: frame size and faces found, for the Faces page
const tracks = new Map();         // camId -> [{ id: person id, box, t }]: the faces of the camera's last frames
// Frames narrower than this many smallest faces (minFacePx) rarely show a face big enough to recognize: the Faces
// page warns about them (640 px at the default 40 px; 320 px at 20 px).
const MIN_USEFUL_FACES = 16;

const toB64 = e => Buffer.from(e.buffer, e.byteOffset, e.byteLength).toString('base64');
const vecCache = new Map();       // personId -> { ref: templates array, vecs: Float32Array[] }
function vecsOf(p) {
  const c = vecCache.get(p.id);
  if (c && c.ref === p.templates && c.n === p.templates.length) return c.vecs;
  const vecs = p.templates.map(x => { const b = Buffer.from(x.e, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); });
  vecCache.set(p.id, { ref: p.templates, n: p.templates.length, vecs });
  return vecs;
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
// How alike a signature and a person are: its cosine similarity (-1..1) to their closest signature. A signature of
// another model (another length: one not made again yet, remakeSignatures) is alike to nothing.
const simTo = (emb, p) => { let s = -1; for (const v of vecsOf(p)) { if (v.length !== emb.length) continue; const d = dot(emb, v); if (d > s) s = d; } return s; };
// How alike two people are: their two closest signatures.
const simOf = (p, q) => { let s = -1; for (const v of vecsOf(p)) { const d = simTo(v, q); if (d > s) s = d; } return s; };

// The person of this site whose signatures are closest to this one, and how close (cosine similarity, -1..1). A watchlist
// person who reaches the threshold wins over a closer one who is not on it: the same face can also exist as an
// unmerged unknown entry, and that duplicate must never hide a watchlist match.
function bestMatch(emb, skip, threshold, siteId) {
  let best = null, sim = -1, watched = null, wsim = -1;
  for (const p of faceDb.people) {
    if (p.siteId !== siteId || skip?.has(p.id)) continue;
    const d = simTo(emb, p);
    if (d > sim) { sim = d; best = p; }
    if (p.watch && d > wsim) { wsim = d; watched = p; }
  }
  return watched && wsim >= threshold ? { person: watched, sim: wsim } : { person: best, sim };
}

// ---------- models and worker ----------
function startEngine() {
  if (pool.length || starting) return starting;
  starting = (async () => {
    try {
      state.status = 'starting'; state.error = '';
      const downloading = () => { state.status = 'downloading'; };
      const det = await ensureModel(MODELS.faceDet, downloading), rec = await ensureModel(MODELS.faceRec, downloading);
      state.status = 'starting';
      const cache = engineCache(); // the engine's compiled models (models.js): a restart compiles them again in a fraction of the time
      const slots = Array.from({ length: poolSize() }, () => ({ w: new Worker(new URL('./face-worker.js', import.meta.url), { workerData: { det, rec, cache } }), ready: false, busy: false }));
      pool = slots; assigned.clear(); nextSlot = 0;
      await Promise.all(slots.map(slot => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('The face engine did not start within 60 s')), 60000);
        slot.w.once('message', m => { clearTimeout(t); m.type === 'ready' ? resolve() : reject(new Error(m.error || 'Face engine failed')); });
        slot.w.once('error', e => { clearTimeout(t); reject(e); });
      })));
      for (const slot of slots) {
        slot.ready = true;
        slot.w.on('message', m => onMessage(slot, m));
        slot.w.on('error', e => fail(e.message));
        slot.w.on('exit', () => { if (pool.includes(slot)) fail('A face worker stopped unexpectedly'); });
      }
      state.status = 'ready'; state.startedAt = Date.now(); pump();
      remakeSignatures();
    } catch (e) { fail(e.message); }
    finally { starting = null; }
  })();
  return starting;
}
// Stop the threads: each finishes its frame, frees its models and ends (face-worker.js). worker.terminate() while a
// model runs crashes the whole process, so it is only the fallback for a thread that has not ended after 15 s.
function terminatePool() {
  const old = pool; pool = [];
  for (const slot of old) { slot.w.postMessage({ type: 'close' }); setTimeout(() => slot.w.terminate(), 15000).unref(); }
}
function fail(msg) {
  state.status = 'error'; state.error = msg; state.errorAt = Date.now(); console.warn('[faces]', msg);
  terminatePool();
  for (const [id, j] of inFlight) { j.reject?.(new Error(msg)); inFlight.delete(id); }
  while (jobs.length) jobs.shift().reject(new Error(msg));
}
function stopEngine() {
  if (!pool.length) return;
  terminatePool(); state.status = 'off';
  for (const [id, j] of inFlight) { j.reject?.(new Error('Face recognition was stopped')); inFlight.delete(id); }
}

// Give every idle thread its next piece of work: uploaded photos first, then the oldest-waiting camera of its own.
function pump() {
  const optsOf = siteId => { const f = siteSettings(siteId).faces; return { minFacePx: f.minFacePx, detectScore: f.detectScore }; };
  pool.forEach((slot, i) => {
    if (!slot.ready || slot.busy) return;
    let msg, job;
    if (jobs.length) { job = jobs.shift(); msg = { type: 'image', jpeg: job.jpeg, pad: !!job.pad }; }
    else if (remaking) return; // the cameras wait until the saved people have signatures a new face can match
    else {
      const camId = [...pendingFrames.keys()].find(id => slotOf(id) === i); if (!camId) return;
      const jpeg = pendingFrames.get(camId); pendingFrames.delete(camId);
      job = { camId, jpeg, t: Date.now(), siteId: db.cameras.find(c => c.id === camId)?.siteId }; msg = { type: 'frame', camId, jpeg };
    }
    const id = ++seq, ab = job.jpeg.buffer.slice(job.jpeg.byteOffset, job.jpeg.byteOffset + job.jpeg.length);
    inFlight.set(id, job); slot.busy = true; lastWork = Date.now();
    slot.w.postMessage({ ...msg, id, jpeg: ab, opts: optsOf(job.siteId) }, [ab]);
  });
}
function slotOf(camId) {
  if (!assigned.has(camId)) assigned.set(camId, nextSlot++ % Math.max(1, pool.length));
  return assigned.get(camId);
}

function onMessage(slot, m) {
  if (m.type !== 'result') return;
  const job = inFlight.get(m.id); inFlight.delete(m.id); slot.busy = false;
  try {
    if (job?.resolve) { m.error ? job.reject(new Error(m.error)) : job.resolve(m); }
    else if (job && m.error) { state.error = m.error; }
    else if (job) {
      if (m.skipped) { countOf(job.siteId).skipped++; for (const k of tracks.get(job.camId) || []) k.t = job.t; } // nothing moved: the faces are where they were
      else countOf(job.siteId).frames++;
      const ci = camInfo.get(job.camId) || { faces: 0 };
      camInfo.set(job.camId, { ...ci, w: m.width, h: m.height, faces: ci.faces + m.faces.length, at: Date.now() });
      if (m.faces.length) recognize(job, m);
    }
  } catch (e) { console.warn('[faces]', e.message); }
  pump();
}

// A photo's faces (face-worker.js 'image'), before the cameras' frames. pad: the photo is a saved face picture.
const photoFaces = (jpeg, siteId, pad = false) => new Promise((resolve, reject) => { jobs.push({ jpeg, resolve, reject, siteId, pad }); if (starting) starting.then(pump); else pump(); });

// Upgrade to InsightFace's recognizer (2026-12-21): a person whose signatures are another model's (SIG_LEN numbers
// each now; the old model's were 128) gets new ones from their saved face pictures: the cover, then the best
// pictures of their sightings, REMAKE_PICS at most. A person the operator added from a photo keeps the cover's as a
// pinned one. A person in none of whose pictures the new detector finds a face is left without a signature: they
// match nothing until a photo is added, and an unknown one goes with their last sighting (cleanup). Runs when the
// engine starts, on every thread at once, and does nothing once everyone is done; the cameras' frames wait for it
// (pump), or every face of those minutes would start a new person. remaking: { done, total } while it runs.
const SIG_LEN = 512, REMAKE_PICS = 4;
const sigLen = x => Buffer.byteLength(x.e, 'base64') / 4;
let remaking = null;
export async function remakeSignatures() { // exported for a check by hand; the engine's start calls it
  const todo = faceDb.people.filter(p => p.templates.some(x => sigLen(x) !== SIG_LEN));
  if (remaking || !todo.length) return;
  remaking = { done: 0, total: todo.length };
  console.log(`[faces] Making new signatures for ${todo.length} saved people from their face pictures (the face models changed).`);
  let empty = 0;
  const one = async p => {
    const pinned = p.templates.some(x => x.pinned), made = [];
    const pics = [...(p.cover ? [{ file: p.cover, t: p.coverT || p.createdAt, cover: true }] : []),
      ...[...p.sightings].sort((a, b) => (b.q ?? 0) - (a.q ?? 0)).filter(x => x.thumb && x.thumb !== p.cover).map(x => ({ file: x.thumb, t: x.t }))].slice(0, REMAKE_PICS);
    for (const pic of pics) {
      try {
        const r = await photoFaces(fs.readFileSync(path.join(FRAMES_DIR, pic.file)), p.siteId, true);
        const face = r.faces.sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3])[0];
        if (face) made.push({ t: pic.t, e: toB64(new Float32Array(face.emb)), pinned: pinned && !!pic.cover });
      } catch { /* a missing picture, or the engine stopped: the next start goes on */ }
    }
    if (!pool.length) return; // the engine stopped: this person is done at its next start
    p.templates = made; vecCache.delete(p.id);
    if (!made.length) empty++;
    if (++remaking.done % 100 === 0) saveFaces();
  };
  let next = 0;
  await Promise.all(pool.map(async () => { while (next < todo.length && pool.length) await one(todo[next++]); }));
  saveFaces();
  console.log(`[faces] New signatures: ${remaking.done} of ${todo.length} people done${empty ? `, ${empty} of them left without one (no face found in their saved pictures)` : ''}.`);
  remaking = null; pump();
}

// ---------- recognition ----------
// The best picture of a face: confident, big, facing the camera (a profile counts half) and sharp (a blurred one a fifth).
const clarity = f => Math.min(1, Math.max(0, (BLUR_MAX - (f.blur ?? BLUR_CLEAR)) / (BLUR_MAX - BLUR_CLEAR)));
const quality = f => f.score * Math.min(f.box[2], f.box[3]) * (0.5 + 0.5 * (f.frontal ?? 1)) * (0.2 + 0.8 * clarity(f));
const personDir = id => path.join(FACES_DIR, id);
const rel = file => path.relative(FRAMES_DIR, file).split(path.sep).join('/');
// unique: an existing crop is never overwritten (/frames is cached as immutable); a taken name gets -1, -2...
const writeCrop = (p, name, jpeg) => rel(writeFileAtomic(path.join(personDir(p.id), name), jpeg, { unique: true }));
const removeFile = r => { if (r) removeStored(path.join(FRAMES_DIR, r)); };
// Cover image: the best face so far (a new file name each time: /frames is cached as immutable).
function setCover(p, thumb, q, t) {
  if (p.coverQ != null && q <= p.coverQ) return;
  const old = p.cover; p.cover = writeCrop(p, `cover-${t}.jpg`, thumb); p.coverQ = q; p.coverT = t;
  if (old && old !== p.cover && !p.sightings.some(s => s.thumb === old)) removeFile(old);
}
function addTemplate(p, emb, t, pinned = false) {
  p.templates.push({ t, e: toB64(emb), pinned });
  while (p.templates.length > MAX_TEMPLATES) {
    const i = p.templates.findIndex(x => !x.pinned); if (i < 0) break;
    p.templates.splice(i, 1);
  }
  vecCache.delete(p.id); // the list changed, also when it is as long as before (one in, the oldest out)
}
function newPerson(t, fields = {}) {
  const p = { id: 'f_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12), num: ++faceDb.seq, name: '', list: '', note: '', watch: false, severity: 'critical',
    createdAt: t, firstSeen: 0, lastSeen: 0, count: 0, cover: '', coverQ: null, lastAlert: 0, templates: [], sightings: [], ...fields };
  faceDb.people.push(p);
  return p;
}
export const displayName = p => p.name || `Person #${p.num}`;
// The sighting that ended last. Not always sightings[0], the one that started last: a visit on one camera goes on while
// one on another camera starts and ends.
const latestSighting = p => p.sightings.reduce((a, s) => (!a || s.last > a.last ? s : a), null);
// Nobody has said who this is: no name, group or note, not on the watchlist, not added from a photo. Only such entries
// are deleted with their last sighting (cleanup).
const unknown = p => !p.name && !p.list && !p.note && !p.watch && p.source !== 'photo';
// How the AI's prompt names a person the operator named (people.js knownFace): 'Sam (Employee)', 'Person #12 (Staff), on the watchlist'.
const whoOf = p => `${displayName(p)}${p.list ? ` (${p.list})` : ''}${p.watch ? ', on the watchlist' : ''}`;

// The person whose face was about here on this camera's last frames (tracks), not yet given a face of this frame.
const trackGap = cam => Math.max(TRACK_MIN_MS, TRACK_FRAMES * 1000 / Math.max(0.2, facesOf(cam).fps || 1));
function trackOf(cam, box, t, used) {
  const [x, y, w, h] = box, size = Math.max(w, h);
  let best = null, dist = Infinity;
  for (const k of tracks.get(cam.id) || []) {
    if (t - k.t > trackGap(cam) || used.has(k.id)) continue;
    const ks = Math.max(k.box[2], k.box[3]), d = Math.hypot(x + w / 2 - k.box[0] - k.box[2] / 2, y + h / 2 - k.box[1] - k.box[3] / 2);
    if (d < 0.6 * Math.max(size, ks) && size / ks > 0.6 && size / ks < 1.6 && d < dist) { dist = d; best = k; }
  }
  return best && findPerson(best.id);
}

export function recognize(job, r) { // exported for test/faces.test.js; frames come through onMessage
  const cam = db.cameras.find(c => c.id === job.camId); if (!cam) return;
  const f = facesOf(cam), t = job.t, used = new Set(), changed = [], here = [];
  const n = countOf(cam.siteId); n.detections += r.faces.length; n.lastFaceAt = t;
  for (const face of [...r.faces].sort((a, b) => b.score - a.score)) {
    const emb = face.emb instanceof Float32Array ? face.emb : new Float32Array(face.emb);
    const good = face.score >= Math.min(0.95, f.detectScore + QUALITY_MARGIN) && (face.frontal ?? 1) >= MIN_FRONTAL && (face.blur ?? 0) <= BLUR_MAX;
    let { person: p, sim } = bestMatch(emb, used, f.matchThreshold, cam.siteId);
    const matched = !!p && sim >= f.matchThreshold;
    if (!matched) {
      const tracked = trackOf(cam, face.box, t, used), ts = tracked ? simTo(emb, tracked) : -1;
      if (ts >= TRACK_MIN_SIM) { p = tracked; sim = ts; }
      else if (good) { p = newPerson(t, { siteId: cam.siteId }); sim = 1; }
      else continue; // a blurry, partial or turned-away face may match someone known but never starts a new person
    }
    used.add(p.id); here.push({ id: p.id, box: face.box, t });
    // Someone the operator named: the person tracker names the person this face belongs to in the AI's prompt.
    if (!unknown(p)) knownFace(cam.id, t, [face.box[0] / r.width, face.box[1] / r.height, face.box[2] / r.width, face.box[3] / r.height], whoOf(p));
    const q = quality(face), thumb = Buffer.from(face.thumb);
    const last = p.sightings.find(s => s.camId === cam.id);
    if (last && t - last.last < f.sightingGapSec * 1000) {
      last.last = t; last.n = (last.n || 1) + 1;
      if (q > last.q) { removeFile(last.thumb); last.thumb = writeCrop(p, `${last.t}-${t}.jpg`, thumb); last.q = q; last.sim = Math.round(sim * 100) / 100; }
    } else {
      p.sightings.unshift({ t, last: t, n: 1, camId: cam.id, siteId: cam.siteId, thumb: writeCrop(p, `${t}.jpg`, thumb), q, sim: Math.round(sim * 100) / 100 });
      p.count++; changed.push(p);
      for (const s of p.sightings.splice(MAX_SIGHTINGS)) removeFile(s.thumb);
    }
    if (!p.firstSeen) p.firstSeen = t;
    p.lastSeen = t;
    setCover(p, thumb, q, t);
    if (good && (p.templates.length === 0 || (sim >= f.matchThreshold && sim < NEW_TEMPLATE_BELOW))) addTemplate(p, emb, t);
    if (p.watch && sim >= f.matchThreshold && t - (p.lastAlert || 0) >= f.alertCooldownSec * 1000) alertFor(p, cam, job, r, face, sim);
  }
  // The faces of this frame, and those of the last frames not seen again yet (a face the detector missed once).
  tracks.set(cam.id, [...here, ...(tracks.get(cam.id) || []).filter(k => t - k.t <= trackGap(cam) && !used.has(k.id))]);
  saveFaces();
  for (const p of new Set(changed)) broadcast('face', personView(p));
}

function alertFor(p, cam, job, r, face, sim) {
  p.lastAlert = job.t;
  const [x, y, w, h] = face.box, name = displayName(p);
  const objects = [{ label: 'face', attributes: name, box: [x / r.width, y / r.height, w / r.width, h / r.height] }];
  const a = makeAlert({ cam, t: job.t, frame: saveFrame(cam.id, job.t, job.jpeg), severity: p.severity || 'critical', kind: 'face', faceId: p.id, ruleId: null,
    title: `Watchlist face: ${name}`, summary: [p.list, p.note, `${Math.round(sim * 100)}% match`].filter(Boolean).join(' · '), confidence: sim, objects });
  notifyAlert(a, cam, db.sites.find(s => s.id === cam.siteId), job.jpeg);
}

// ---------- camera feeds ----------
// Whether face recognition watches a camera: its site has it on, the camera is enabled, and it is ticked (none
// ticked = every camera of the site). The one place this is decided: the feeds below, clips.js (its pre-roll
// buffers) and Analytics (api.js), which covers these cameras only.
export const watchesFaces = cam => { const f = facesOf(cam); return !!f.enabled && camOn(cam) && (!f.cameraIds?.length || f.cameraIds.includes(cam.id)); };
export const faceCameraIds = () => db.cameras.filter(watchesFaces).map(c => c.id);
export function reconcile() {
  const want = new Set(faceCameraIds());
  for (const [id, un] of follows) if (!want.has(id)) { un(); follows.delete(id); pendingFrames.delete(id); camInfo.delete(id); tracks.delete(id); }
  for (const id of want) if (!follows.has(id)) follows.set(id, follow(id, 'face', jpeg => { pendingFrames.set(id, jpeg); pump(); }));
  // After an error (failed download, crashed worker) it tries again every minute.
  if (want.size && !pool.length && (state.status !== 'error' || Date.now() - state.errorAt > 60000)) startEngine();
  // Off and idle for a minute: free the models' memory (an uploaded photo starts the engine again).
  if (!want.size && pool.length && !pool.some(s => s.busy) && !jobs.length && Date.now() - lastWork > 60000) stopEngine();
}

// A deleted site's people go (purge.js), watchlist included, with their sightings and crops. Returns how many
// sightings went.
export function forgetSites(gone) {
  let n = 0;
  for (const p of [...faceDb.people]) if (gone(p.siteId)) { n += p.sightings.length; removePerson(p); }
  for (const id of [...counts.keys()]) if (gone(id)) counts.delete(id);
  if (n) saveFaces();
  return n;
}

// Retention, hourly: every sighting goes FACE_DAYS (config.js) after it ended, with its picture, whoever it is of.
// An unknown person goes with their last sighting. One who stays has their cover taken again from a sighting kept
// when it is older than that, and their signatures learned before then go (the newest one stays). A named, grouped
// or watchlist person, or one added from a photo, stays with their cover and signatures until deleted.
export function cleanup() {
  const cutoff = Date.now() - FACE_DAYS * 864e5;
  let gone = 0;
  for (const p of [...faceDb.people]) {
    const old = p.sightings.filter(s => s.last < cutoff);
    for (const s of old) removeFile(s.thumb);
    if (old.length) { p.sightings = p.sightings.filter(s => s.last >= cutoff); gone += old.length; }
    if (!unknown(p)) continue;
    if (!p.sightings.length) { removePerson(p); continue; }
    if (p.cover && (p.coverT ?? Number(/cover-(\d+)/.exec(p.cover)?.[1] || 0)) < cutoff) {
      const s = p.sightings.reduce((a, b) => ((b.q ?? 0) > (a.q ?? 0) ? b : a));
      try { const jpeg = fs.readFileSync(path.join(FRAMES_DIR, s.thumb)); p.coverQ = null; setCover(p, jpeg, s.q ?? 0, s.last); } catch { /* its picture is missing: keep the cover */ }
    }
    if (p.templates.some(x => !x.pinned && x.t < cutoff)) {
      const keep = p.templates.filter(x => x.pinned || x.t >= cutoff);
      p.templates = keep.length ? keep : [p.templates.reduce((a, b) => (b.t > a.t ? b : a))];
    }
  }
  if (gone) console.log(`[faces] Deleted ${gone} face sightings older than ${FACE_DAYS} days.`);
  saveFaces();
}

// Upgrade from people shared by every site to people per site (runs at every start; does nothing once each person
// has a site). A person stays in the first site they were seen in; every other site they were seen in gets a copy
// with that site's sightings, and a watchlist or named person is copied to every site, so each site keeps the
// watchlist it had. Copies get their own crop files, as removePerson deletes a person's folder.
function splitBySite() {
  const loose = faceDb.people.filter(p => !p.siteId);
  if (!loose.length || !db.sites.length) return;
  const known = new Set(db.sites.map(s => s.id));
  const copyFile = (r, to) => { if (!r) return r; const dst = path.join(personDir(to.id), path.basename(r)); try { fs.mkdirSync(personDir(to.id), { recursive: true }); fs.copyFileSync(path.join(FRAMES_DIR, r), dst); return rel(dst); } catch { return ''; } };
  for (const p of loose) {
    const seen = [...new Set(p.sightings.map(s => s.siteId).filter(id => known.has(id)))];
    const sites = p.watch || p.name || p.source === 'photo' ? [...new Set([...seen, ...db.sites.map(s => s.id)])] : seen.length ? seen : [db.sites[0].id];
    const all = p.sightings;
    const own = id => all.filter(s => s.siteId === id || (id === sites[0] && !known.has(s.siteId)));
    for (const id of sites.slice(1)) {
      const c = newPerson(p.createdAt, { ...structuredClone({ ...p, sightings: [] }), id: 'f_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12), num: ++faceDb.seq, siteId: id });
      c.sightings = own(id).map(s => ({ ...s, thumb: copyFile(s.thumb, c) }));
      c.cover = copyFile(p.cover, c); c.count = c.sightings.length;
      c.firstSeen = c.sightings.at(-1)?.t || 0; c.lastSeen = latestSighting(c)?.last || 0; c.lastAlert = 0;
      for (const s of own(id)) removeFile(s.thumb);
    }
    p.siteId = sites[0]; p.sightings = own(sites[0]);
    if (sites.length > 1) { p.count = p.sightings.length; p.firstSeen = p.sightings.at(-1)?.t || 0; p.lastSeen = latestSighting(p)?.last || 0; }
  }
  saveFaces();
}

// One-time repair (2026-12-18): versions 1.0.54-1.0.55 merged unknown entries automatically, and the merges chained
// different people into one entry (on MOBIL one went from 49 sightings to 358 of many people). The people are put
// back as the update script's backup from just before 1.0.54 holds them (backups/<time>-before-97219a3.tar.gz,
// database/faces.json; scripts/setup-server.sh), with every picture a merge moved taken back to its person's folder;
// the people first seen since are kept. Sightings the restored people had in those minutes, and pictures a merge
// deleted, are lost (a sighting without its picture goes; a missing cover is taken from a sighting). Runs once:
// faceDb.restored names the backup.
const BEFORE_MERGES = '-before-97219a3.tar.gz';
// One file of a .tar.gz (ustar headers, as GNU tar writes them), or null.
function fileInTarGz(file, name) {
  const buf = zlib.gunzipSync(fs.readFileSync(file)), str = (o, n) => buf.toString('utf8', o, o + n).replace(/\0[\s\S]*$/, '');
  for (let o = 0; o + 512 <= buf.length;) {
    if (!buf[o]) break;
    const size = parseInt(str(o + 124, 12).trim() || '0', 8), prefix = str(o + 345, 155), full = (prefix ? prefix + '/' : '') + str(o, 100);
    if (full.replace(/^\.\//, '') === name) return buf.subarray(o + 512, o + 512 + size);
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return null;
}
function restoreBeforeMerges() {
  if (faceDb.restored) return;
  const file = [...new Set([STORAGE_DIR, DATA_DIR].map(d => path.join(d, 'backups')))]
    .flatMap(d => { try { return fs.readdirSync(d).filter(n => n.endsWith(BEFORE_MERGES)).map(n => path.join(d, n)); } catch { return []; } }).sort()[0];
  if (!file) return;
  let old;
  try { old = JSON.parse(fileInTarGz(file, 'database/faces.json')?.toString('utf8') || 'null'); } catch (e) { return console.warn('[faces] Restore from', file, 'failed:', e.message); }
  if (!Array.isArray(old?.people)) return;
  const known = new Set(old.people.map(p => p.id)), added = faceDb.people.filter(p => !known.has(p.id) && p.num > (old.seq || 0));
  const people = [...old.people, ...added], refs = p => [p.cover, ...p.sightings.map(s => s.thumb)].filter(Boolean);
  // Where each face picture is now, by file name, leaving out pictures already where a restored person wants them
  // (two faces of one frame have pictures of the same name, each in its own person's folder).
  const wanted = new Set(people.flatMap(refs).map(r => path.join(FRAMES_DIR, r))), where = new Map();
  for (const d of fs.existsSync(FACES_DIR) ? fs.readdirSync(FACES_DIR, { withFileTypes: true }) : []) if (d.isDirectory()) for (const f of fs.readdirSync(path.join(FACES_DIR, d.name))) {
    const full = path.join(FACES_DIR, d.name, f);
    if (!wanted.has(full)) { if (!where.has(f)) where.set(f, []); where.get(f).push(full); }
  }
  let moved = 0, lost = 0;
  const bring = r => {
    const want = path.join(FRAMES_DIR, r);
    if (fs.existsSync(want)) return r;
    const from = (where.get(path.basename(r)) || []).find(x => fs.existsSync(x));
    try { if (!from) throw new Error(); fs.mkdirSync(path.dirname(want), { recursive: true }); fs.renameSync(from, want); moved++; return r; } catch { lost++; return ''; }
  };
  for (const p of old.people) {
    p.sightings = p.sightings.filter(s => (s.thumb = s.thumb && bring(s.thumb)));
    if (p.cover && !(p.cover = bring(p.cover))) {
      const s = [...p.sightings].sort((a, b) => (b.q ?? 0) - (a.q ?? 0))[0];
      p.coverQ = null;
      if (s) try { setCover(p, fs.readFileSync(path.join(FRAMES_DIR, s.thumb)), s.q ?? 0, s.last); } catch { /* no picture left */ }
    }
  }
  faceDb.people = people; faceDb.seq = Math.max(faceDb.seq || 0, old.seq || 0); faceDb.qualityV = old.qualityV; faceDb.restored = path.basename(file);
  vecCache.clear(); tracks.clear();
  saveFaces();
  console.log(`[faces] Restored ${old.people.length} people from ${faceDb.restored} (undoing the automatic merges of 1.0.54-1.0.55), kept ${added.length} seen since; ${moved} pictures moved back, ${lost} missing.`);
}

export function startFaces() {
  dropRetiredModels();
  splitBySite();
  restoreBeforeMerges();
  // Picture quality counts blur since 1.0.57 (quality: a fifth to all of what it was without it): the stored ones,
  // chosen without it, are scaled by 0.6, so a sharp picture takes over a blurred cover and a blurred one does not.
  if (faceDb.qualityV !== 3) {
    const k = faceDb.qualityV === 2 ? 0.6 / 0.75 : 0.6;
    for (const p of faceDb.people) { if (p.coverQ != null) p.coverQ *= k; for (const s of p.sightings) if (s.q != null) s.q *= k; }
    faceDb.qualityV = 3; saveFaces();
  }
  reconcile();
  setInterval(reconcile, 5000);
  setInterval(cleanup, 3600e3);
  setTimeout(cleanup, 90e3);
}

// One site's view: its switch, its cameras, its people and what the engine did for it (counts); the engine's status
// and threads are the server's.
export function facesStatus(siteId) {
  const f = siteSettings(siteId).faces, mine = id => db.cameras.find(c => c.id === id)?.siteId === siteId, people = faceDb.people.filter(p => p.siteId === siteId);
  return { enabled: f.enabled, status: f.enabled ? state.status : 'off', workers: pool.length, error: state.error, ...countOf(siteId), cameras: [...follows.keys()].filter(mine).map(id => ({ id, ...camInfo.get(id), small: (camInfo.get(id)?.w || Infinity) < MIN_USEFUL_FACES * (f.minFacePx || 40) })),
    queue: pendingFrames.size + jobs.length, faceDays: FACE_DAYS, remaking,
    people: people.length, watched: people.filter(p => p.watch).length };
}
// After a settings change: retry at once after an error, and rebuild the pool when its size setting changed.
export function restartFaces() {
  if (state.status === 'error') { state.status = 'off'; state.error = ''; }
  if (pool.length && pool.length !== poolSize()) stopEngine();
  reconcile();
}

// ---------- people (API) ----------
// cover: the person's best picture (their page, look-alikes); last: when, where and how they were seen last (the
// picture of that sighting), which a card shows together. sees: only the sightings someone may see (api.js personOut).
export function personView(p, full = false, sees = null) {
  const seen = sees ? { sightings: p.sightings.filter(sees) } : p, s = latestSighting(seen);
  const v = { id: p.id, siteId: p.siteId, num: p.num, name: p.name, label: displayName(p), list: p.list, note: p.note, watch: p.watch, severity: p.severity,
    createdAt: p.createdAt, firstSeen: p.firstSeen, lastSeen: p.lastSeen, count: p.count, cover: p.cover, photos: p.templates.length,
    lastCamId: s?.camId || '', last: s ? { t: s.last, camId: s.camId, thumb: s.thumb } : null, source: p.source || 'camera' };
  if (full) v.sightings = seen.sightings.map(s => ({ t: s.t, last: s.last, n: s.n, camId: s.camId, siteId: s.siteId, thumb: s.thumb, sim: s.sim }));
  return v;
}
export const findPerson = id => faceDb.people.find(p => p.id === id);
// The people of p's site who look most like p (their closest signatures), for the person's page: possible duplicates.
export function similarPeople(p, n = 8, min = 0.3) {
  if (!p.templates.length) return [];
  return faceDb.people.filter(q => q !== p && q.siteId === p.siteId).map(q => ({ person: q, sim: simOf(p, q) }))
    .filter(x => x.sim >= min).sort((a, b) => b.sim - a.sim).slice(0, n);
}

export function updatePerson(p, b) {
  if (typeof b.name === 'string') p.name = b.name.trim().slice(0, 80);
  if (typeof b.list === 'string') p.list = b.list.trim().slice(0, 40);
  if (typeof b.note === 'string') p.note = b.note.trim().slice(0, 300);
  if (typeof b.watch === 'boolean') p.watch = b.watch;
  if (['info', 'warning', 'critical'].includes(b.severity)) p.severity = b.severity;
  saveFaces();
  return p;
}

// The people seen around an alert: on its camera and on the site's other cameras face recognition watches, from
// AROUND_MS before its moment to as long after (a thief's face is often seen at the door, not where they took the
// item). Returns [{ person, sighting }], each person once (their sighting nearest the alert), nearest first.
const AROUND_MS = 180e3;
export function facesAround(alert) {
  const t = alert.time, out = new Map();
  for (const p of faceDb.people) {
    if (p.siteId !== alert.siteId) continue;
    for (const s of p.sightings) {
      if (s.t > t + AROUND_MS || (s.last || s.t) < t - AROUND_MS) continue;
      const gap = s.t > t ? s.t - t : Math.max(0, t - (s.last || s.t)), was = out.get(p.id);
      if (!was || gap < was.gap) out.set(p.id, { person: p, sighting: s, gap });
    }
  }
  return [...out.values()].sort((a, b) => a.gap - b.gap).slice(0, 24);
}

export function removePerson(p) {
  faceDb.people = faceDb.people.filter(x => x !== p); vecCache.delete(p.id);
  removeStored(personDir(p.id), { recursive: true });
  saveFaces();
}

export function removeSighting(p, t) {
  const s = p.sightings.find(x => x.t === t); if (!s) return false;
  removeFile(s.thumb); p.sightings = p.sightings.filter(x => x !== s); p.count = Math.max(0, p.count - 1);
  // The signature learned from that sighting goes too: it may have been someone else.
  p.templates = p.templates.filter(x => x.pinned || x.t < s.t || x.t > s.last);
  saveFaces();
  return true;
}

// Two entries that are the same person: move everything of `src` into `dst`.
export function mergePeople(src, dst) {
  fs.mkdirSync(personDir(dst.id), { recursive: true });
  const move = r => {
    if (!r) return r;
    const from = path.join(FRAMES_DIR, r), to = path.join(personDir(dst.id), path.basename(r));
    try { fs.renameSync(from, to); return rel(to); } catch { return r; }
  };
  for (const s of src.sightings) s.thumb = move(s.thumb);
  dst.sightings = [...dst.sightings, ...src.sightings].sort((a, b) => b.t - a.t);
  for (const s of dst.sightings.splice(MAX_SIGHTINGS)) removeFile(s.thumb);
  const pinned = [...dst.templates, ...src.templates].filter(x => x.pinned), rest = [...dst.templates, ...src.templates].filter(x => !x.pinned).sort((a, b) => a.t - b.t);
  // Every pinned one (an uploaded photo's) stays; the newest of the others fill what is left of MAX_TEMPLATES.
  dst.templates = [...pinned, ...rest.slice(rest.length - Math.max(0, MAX_TEMPLATES - pinned.length))];
  if ((src.coverQ ?? -1) > (dst.coverQ ?? -1)) { removeFile(dst.cover); dst.cover = move(src.cover); dst.coverQ = src.coverQ; dst.coverT = src.coverT; } else removeFile(src.cover);
  dst.count += src.count;
  const firsts = [dst.firstSeen, src.firstSeen].filter(Boolean);
  dst.firstSeen = firsts.length ? Math.min(...firsts) : 0; // neither seen on a camera yet: 0
  dst.lastSeen = Math.max(dst.lastSeen, src.lastSeen);
  for (const k of ['name', 'list', 'note']) if (!dst[k]) dst[k] = src[k];
  dst.watch = dst.watch || src.watch;
  let moved = 0; for (const a of db.alerts) if (a.faceId === src.id) { a.faceId = dst.id; moved++; }
  if (moved) saveDb();
  for (const list of tracks.values()) for (const k of list) if (k.id === src.id) k.id = dst.id;
  removePerson(src);
  vecCache.delete(dst.id);
  saveFaces();
  return dst;
}

// An uploaded photo (JPEG): its largest face becomes a new watchlist person of the site, or another photo of `person`.
export async function enroll(jpeg, fields, person, siteId) {
  startEngine();
  const r = await photoFaces(jpeg, person?.siteId || siteId);
  const face = r.faces.sort((a, b) => b.box[2] * b.box[3] - a.box[2] * a.box[3])[0];
  if (!face) throw new Error('No face found in this photo. Use a clear, front-facing photo where the face is at least 60 pixels wide.');
  const t = Date.now(), emb = new Float32Array(face.emb), thumb = Buffer.from(face.thumb);
  const p = person || newPerson(t, { watch: true, source: 'photo', siteId });
  if (!person) updatePerson(p, fields);
  addTemplate(p, emb, t, true);
  setCover(p, thumb, Math.max(quality(face), (p.coverQ ?? 0) + 1e-6), t); // an uploaded photo is the reference picture
  vecCache.delete(p.id);
  saveFaces();
  audit(person ? `Photo added to face: ${displayName(p)}` : `Face added to watchlist from a photo: ${displayName(p)}`);
  return p;
}
