// Face recognition. Runs locally (no AI key, no per-frame cost, faces never leave the server):
// 1. Each watched camera's 'face' stream (stream.js) gives about one frame per second.
// 2. A pool of face-worker.js threads finds the faces in it and turns each into a signature (128 numbers). Each
//    camera always goes to the same thread (its motion check needs the previous frame).
// 3. Here every signature is compared with the people already seen: a close enough match is the same person
//    (a new sighting); a face where one was on the camera's last frames is that person (tracks); otherwise a clear face
//    starts a new unknown person. All of them are listed on the Faces page, a page at a time.
//    Two unknown entries that prove to be one person are merged: at once when one face matches both, and by the
//    dedupe sweep every few minutes (dedupe).
// 4. A person on the watchlist raises a critical alert (with the frame) the moment they are recognized again,
//    sent like every other alert (browser, webhook, Telegram).
// Each site is independent: a person belongs to one site (person.siteId) and is matched only against faces seen or
// enrolled in that site, by that site's face settings (db.js siteSettings). Only the worker threads are shared.
// The face models (OpenCV Zoo, Apache-2.0) are downloaded once into the storage folder's models/ (models.js).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { db, faceDb, saveFaces, saveDb, audit, siteSettings } from './db.js';
import { FACES_DIR, FRAMES_DIR, FACE_DAYS } from './config.js'; // the folders are live: they follow a storage move, so read them at call time
import { follow } from './stream.js';
import { broadcast, notifyAlert } from './events.js';
import { saveFrame, makeAlert } from './alerts.js';
import { writeFileAtomic, removeStored } from './storage.js';
import { ZOO, ensureModel } from './models.js';

const MODELS = {
  det: { file: 'face_detection_yunet_2023mar.onnx', url: `${ZOO}/face_detection_yunet/face_detection_yunet_2023mar.onnx`, sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' },
  rec: { file: 'face_recognition_sface_2021dec.onnx', url: `${ZOO}/face_recognition_sface/face_recognition_sface_2021dec.onnx`, sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79' }
};
const MAX_TEMPLATES = 12;   // signatures kept per person (different angles and light)
const NEW_TEMPLATE_BELOW = 0.8; // a recognized face this different from what we have is worth keeping
const MAX_SIGHTINGS = 300;
const QUALITY_MARGIN = 0.1; // a new person or a new signature needs this much more detector confidence
const MIN_FRONTAL = 0.4;    // ...and a face turned no further than this from the camera (face-worker.js faceShape)
// The same face from one frame to the next (tracks): a face about where one was on the same camera's last frames
// (within TRACK_FRAMES frame intervals, at least TRACK_MIN_MS, as the workers do not always keep up with the frame
// rate; frames the worker skipped because nothing moved keep the faces where they were) is that person at a similarity of TRACK_MIN_SIM, below what a match needs: the face turned or blurred, the
// person did not change. On MOBIL's 2,331 entries (2026-12-18) 63% of the pairs of entries of one person were made
// that way, on one camera within 10 s of each other or at the same time.
const TRACK_FRAMES = 2.5, TRACK_MIN_MS = 2500, TRACK_MIN_SIM = 0.2, TRACK_MERGE_SIM = 0.3;
// Two unknown entries are one person (merged automatically: autoMerge) when they are at least MERGE_MIN alike, and at
// least as alike as Match strictness asks: one face that matches both, or the dedupe sweep's closest signatures of two
// entries seen within DEDUPE_HOURS of each other. Measured on MOBIL's faces (2026-12-18): 0.55 grouped pictures of one
// person each and cut the entries of a day by about half; 0.50 chained hooded, blurry faces of different people.
const MERGE_MIN = 0.55, DEDUPE_HOURS = 2, DEDUPE_EVERY_MS = 10 * 60e3;
// A face's sharpness (face-worker.js sharpness) counts in which picture of a person is kept (quality): this much and
// more counts in full. It is no gate: it also depends on light and skin, so a dim face scores low however clear.
const SHARP_FULL = 60;

const state = { status: 'off', error: '', errorAt: 0, frames: 0, skipped: 0, detections: 0, lastFaceAt: 0, startedAt: 0, merged: 0 };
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
const dirty = new Set();          // people with a new signature since the last dedupe sweep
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
// How alike a signature and a person are: its cosine similarity (-1..1) to their closest signature.
const simTo = (emb, p) => { let s = -1; for (const v of vecsOf(p)) { const d = dot(emb, v); if (d > s) s = d; } return s; };
// How alike two people are: their two closest signatures.
const simOf = (p, q) => { let s = -1; for (const v of vecsOf(p)) { const d = simTo(v, q); if (d > s) s = d; } return s; };

// The person of this site whose signatures are closest to this one, and how close (cosine similarity, -1..1), and the
// next closest other person (second, sim2). A watchlist person who reaches the threshold wins over a closer one who
// is not on it: the same face can also exist as an unmerged unknown entry, and that duplicate must never hide a
// watchlist match.
function bestMatch(emb, skip, threshold, siteId) {
  let best = null, sim = -1, second = null, sim2 = -1, watched = null, wsim = -1;
  for (const p of faceDb.people) {
    if (p.siteId !== siteId || skip?.has(p.id)) continue;
    const d = simTo(emb, p);
    if (d > sim) { second = best; sim2 = sim; best = p; sim = d; } else if (d > sim2) { second = p; sim2 = d; }
    if (p.watch && d > wsim) { wsim = d; watched = p; }
  }
  return watched && wsim >= threshold && watched !== best ? { person: watched, sim: wsim, second: null, sim2: -1 } : { person: best, sim, second, sim2 };
}

// ---------- models and worker ----------
function startEngine() {
  if (pool.length || starting) return starting;
  starting = (async () => {
    try {
      state.status = 'starting'; state.error = '';
      const downloading = () => { state.status = 'downloading'; };
      const det = await ensureModel(MODELS.det, downloading), rec = await ensureModel(MODELS.rec, downloading);
      state.status = 'starting';
      const slots = Array.from({ length: poolSize() }, () => ({ w: new Worker(new URL('./face-worker.js', import.meta.url), { workerData: { det, rec } }), ready: false, busy: false }));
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
    if (jobs.length) { job = jobs.shift(); msg = { type: 'image', jpeg: job.jpeg }; }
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
      if (m.skipped) { state.skipped++; for (const k of tracks.get(job.camId) || []) k.t = job.t; } // nothing moved: the faces are where they were
      else state.frames++;
      const ci = camInfo.get(job.camId) || { faces: 0 };
      camInfo.set(job.camId, { ...ci, w: m.width, h: m.height, faces: ci.faces + m.faces.length, at: Date.now() });
      if (m.faces.length) recognize(job, m);
    }
  } catch (e) { console.warn('[faces]', e.message); }
  pump();
}

// ---------- recognition ----------
// The best picture of a face: confident, big, facing the camera (a profile counts half) and sharp (a blurred one half).
const quality = f => f.score * Math.min(f.box[2], f.box[3]) * (0.5 + 0.5 * (f.frontal ?? 1)) * (0.5 + 0.5 * Math.min(1, (f.sharp ?? SHARP_FULL) / SHARP_FULL));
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
}
function newPerson(t, fields = {}) {
  const p = { id: 'f_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12), num: ++faceDb.seq, name: '', list: '', note: '', watch: false, severity: 'critical',
    createdAt: t, firstSeen: 0, lastSeen: 0, count: 0, cover: '', coverQ: null, lastAlert: 0, templates: [], sightings: [], ...fields };
  faceDb.people.push(p);
  return p;
}
export const displayName = p => p.name || `Person #${p.num}`;
// Nobody has said who this is: no name, group or note, not on the watchlist, not added from a photo. Only such entries
// are merged automatically and deleted with their last sighting (cleanup).
const unknown = p => !p.name && !p.list && !p.note && !p.watch && p.source !== 'photo';
const mergeSimOf = f => Math.max(MERGE_MIN, f.matchThreshold);
// Two unknown entries of one person: the newer goes into the older, which keeps its number. Returns the one kept.
function autoMerge(a, b) {
  const [src, dst] = a.num > b.num ? [a, b] : [b, a];
  if (!faceDb.people.includes(src) || !faceDb.people.includes(dst)) return faceDb.people.includes(a) ? a : b; // one was deleted meanwhile
  mergePeople(src, dst); state.merged++;
  return dst;
}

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
  const f = facesOf(cam), t = job.t, used = new Set(), changed = [], here = [], mergeSim = mergeSimOf(f);
  state.detections += r.faces.length; state.lastFaceAt = t;
  for (const face of [...r.faces].sort((a, b) => b.score - a.score)) {
    const emb = face.emb instanceof Float32Array ? face.emb : new Float32Array(face.emb);
    const good = face.score >= Math.min(0.95, f.detectScore + QUALITY_MARGIN) && (face.frontal ?? 1) >= MIN_FRONTAL;
    let { person: p, sim, second, sim2 } = bestMatch(emb, used, f.matchThreshold, cam.siteId);
    const tracked = trackOf(cam, face.box, t, used), matched = !!p && sim >= f.matchThreshold;
    if (matched) {
      // One face that matches two unknown entries, or matches one where the other was a moment ago: one person.
      if (second && sim2 >= mergeSim && unknown(p) && unknown(second)) p = autoMerge(p, second);
      if (tracked && tracked !== p && unknown(p) && unknown(tracked) && simTo(emb, tracked) >= TRACK_MERGE_SIM) p = autoMerge(p, tracked);
    } else {
      const ts = tracked ? simTo(emb, tracked) : -1;
      if (ts >= TRACK_MIN_SIM) { p = tracked; sim = ts; }
      else if (good) { p = newPerson(t, { siteId: cam.siteId }); sim = 1; }
      else continue; // a blurry, partial or turned-away face may match someone known but never starts a new person
    }
    used.add(p.id); here.push({ id: p.id, box: face.box, t });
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
    if (good && (p.templates.length === 0 || sim < NEW_TEMPLATE_BELOW)) { addTemplate(p, emb, t); dirty.add(p.id); }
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
export const watchesFaces = cam => { const f = facesOf(cam); return !!f.enabled && cam.enabled !== false && (!f.cameraIds?.length || f.cameraIds.includes(cam.id)); };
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

// The dedupe sweep, every DEDUPE_EVERY_MS: two unknown entries seen within DEDUPE_HOURS of each other whose closest
// signatures are as alike as an automatic merge needs (mergeSimOf) are one person, and the
// newer goes into the older. The first sweep after a start looks at everyone, later ones at the people with a new
// signature since. It pauses every few people, so a sweep over thousands of entries never holds up video or the API.
let swept = false, sweeping = false;
export async function dedupe() { // exported for test/faces.test.js; runs on its own timer (startFaces)
  if (sweeping) return;
  sweeping = true;
  try {
    const ids = swept ? [...dirty] : faceDb.people.map(p => p.id), byHour = new Map(), hour = t => Math.floor(t / 3600e3);
    dirty.clear(); swept = true;
    const hoursOf = (p, pad) => { const hs = new Set(); for (const s of p.sightings) for (let h = hour(s.t) - pad; h <= Math.min(hour(s.last), hour(s.t) + 48) + pad; h++) hs.add(h); return hs; };
    for (const p of faceDb.people) if (unknown(p) && p.templates.length) for (const h of hoursOf(p, 0)) { const k = `${p.siteId}|${h}`; if (!byHour.has(k)) byHour.set(k, []); byHour.get(k).push(p); }
    let merged = 0, n = 0;
    for (const id of ids) {
      if (++n % 5 === 0) await new Promise(r => setImmediate(r));
      let p = findPerson(id);
      if (!p || !unknown(p) || !p.templates.length) continue;
      const need = mergeSimOf(siteSettings(p.siteId).faces), looked = new Set([p]);
      for (const h of hoursOf(p, DEDUPE_HOURS)) for (const q of byHour.get(`${p.siteId}|${h}`) || []) {
        if (looked.has(q)) continue;
        looked.add(q);
        if (unknown(q) && faceDb.people.includes(q) && simOf(p, q) >= need) { p = autoMerge(p, q); looked.add(p); merged++; }
      }
    }
    if (merged) console.log(`[faces] Merged ${merged} duplicate entries of the same person.`);
  } catch (e) { console.warn('[faces] dedupe:', e.message); }
  finally { sweeping = false; }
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
      c.firstSeen = c.sightings.at(-1)?.t || 0; c.lastSeen = c.sightings[0]?.last || 0; c.lastAlert = 0;
      for (const s of own(id)) removeFile(s.thumb);
    }
    p.siteId = sites[0]; p.sightings = own(sites[0]);
    if (sites.length > 1) { p.count = p.sightings.length; p.firstSeen = p.sightings.at(-1)?.t || 0; p.lastSeen = p.sightings[0]?.last || 0; }
  }
  saveFaces();
}

export function startFaces() {
  splitBySite();
  // Picture quality counts sharpness since 2026-12-18 (quality: 0.5 to 1 times what it was): the stored ones are
  // scaled by the middle of that, so a sharper picture can still take over a cover chosen before.
  if (faceDb.qualityV !== 2) {
    for (const p of faceDb.people) { if (p.coverQ != null) p.coverQ *= 0.75; for (const s of p.sightings) if (s.q != null) s.q *= 0.75; }
    faceDb.qualityV = 2; saveFaces();
  }
  reconcile();
  setInterval(reconcile, 5000);
  setInterval(cleanup, 3600e3);
  setTimeout(cleanup, 90e3);
  setTimeout(dedupe, 120e3);
  setInterval(dedupe, DEDUPE_EVERY_MS);
}

// One site's view: its switch, its cameras and its people; the engine (status, workers, counters) is the server's.
export function facesStatus(siteId) {
  const f = siteSettings(siteId).faces, mine = id => db.cameras.find(c => c.id === id)?.siteId === siteId, people = faceDb.people.filter(p => p.siteId === siteId);
  return { enabled: f.enabled, status: f.enabled ? state.status : 'off', workers: pool.length, error: state.error, frames: state.frames, skipped: state.skipped, detections: state.detections,
    lastFaceAt: state.lastFaceAt, cameras: [...follows.keys()].filter(mine).map(id => ({ id, ...camInfo.get(id), small: (camInfo.get(id)?.w || Infinity) < MIN_USEFUL_FACES * (f.minFacePx || 40) })),
    queue: pendingFrames.size + jobs.length, merged: state.merged, faceDays: FACE_DAYS,
    people: people.length, watched: people.filter(p => p.watch).length };
}
// After a settings change: retry at once after an error, and rebuild the pool when its size setting changed.
export function restartFaces() {
  if (state.status === 'error') { state.status = 'off'; state.error = ''; }
  if (pool.length && pool.length !== poolSize()) stopEngine();
  reconcile();
}

// ---------- people (API) ----------
export function personView(p, full = false) {
  const v = { id: p.id, siteId: p.siteId, num: p.num, name: p.name, label: displayName(p), list: p.list, note: p.note, watch: p.watch, severity: p.severity,
    createdAt: p.createdAt, firstSeen: p.firstSeen, lastSeen: p.lastSeen, count: p.count, cover: p.cover, photos: p.templates.length,
    lastCamId: p.sightings[0]?.camId || '', source: p.source || 'camera' };
  if (full) v.sightings = p.sightings.map(s => ({ t: s.t, last: s.last, n: s.n, camId: s.camId, siteId: s.siteId, thumb: s.thumb, sim: s.sim }));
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
  dst.templates = [...pinned, ...rest].slice(-Math.max(MAX_TEMPLATES, pinned.length));
  if ((src.coverQ ?? -1) > (dst.coverQ ?? -1)) { removeFile(dst.cover); dst.cover = move(src.cover); dst.coverQ = src.coverQ; dst.coverT = src.coverT; } else removeFile(src.cover);
  dst.count += src.count;
  dst.firstSeen = Math.min(...[dst.firstSeen, src.firstSeen].filter(Boolean), Infinity) || 0;
  dst.lastSeen = Math.max(dst.lastSeen, src.lastSeen);
  for (const k of ['name', 'list', 'note']) if (!dst[k]) dst[k] = src[k];
  dst.watch = dst.watch || src.watch;
  let moved = 0; for (const a of db.alerts) if (a.faceId === src.id) { a.faceId = dst.id; moved++; }
  if (moved) saveDb();
  for (const list of tracks.values()) for (const k of list) if (k.id === src.id) k.id = dst.id;
  dirty.delete(src.id); dirty.add(dst.id);
  removePerson(src);
  vecCache.delete(dst.id);
  saveFaces();
  return dst;
}

// An uploaded photo (JPEG): its largest face becomes a new watchlist person of the site, or another photo of `person`.
export async function enroll(jpeg, fields, person, siteId) {
  startEngine();
  const r = await new Promise((resolve, reject) => { jobs.push({ jpeg, resolve, reject, siteId: person?.siteId || siteId }); if (starting) starting.then(pump); else pump(); });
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
