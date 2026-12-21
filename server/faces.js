// Face recognition. Runs locally (no AI key, no per-frame cost, faces never leave the server):
// 1. Each watched camera's 'face' stream (stream.js) gives a few frames a second (the face settings' fps), each
//    with ffmpeg's small grey picture of it: a frame in which nothing moved since the last one read is not read
//    (onFrame). The others wait their turn, a camera's in order, none thrown away while a thread is busy (waiting).
// 2. A pool of face-worker.js threads finds the faces in a frame and turns each into a signature (512 numbers). Any
//    thread reads any camera's frame, the frame that waited longest first; one camera's frames are read by several
//    threads at once and recognized in their own order (onMessage).
// 3. Here every signature is compared with the people already seen: a close enough match is the same person
//    (a new sighting); a face where one was on the camera's last frames is that person (tracks); otherwise the face
//    starts a new unknown person. No face a thread found is dropped (owner, 2026-12-21: "I don't want to miss any
//    single customer face"): one too blurred, turned or unsure to recognize anyone by starts an unclear person, an
//    entry with its picture that the faces of that visit join and no later face is matched to; a clear face of the
//    visit takes it over (recognize). All of them are listed on the Faces page, a page at a time; a person's page lists
//    the people who look most like them (similarPeople), to merge by hand. Nothing is merged automatically: in
//    1.0.54-1.0.55 automatic merges chained different people into one entry (restoreBeforeMerges).
// 4. A person on the watchlist raises a critical alert (with the frame) the moment they are recognized again,
//    sent like every other alert (browser, webhook, Telegram).
// 5. Anyone the operator named (a name, a group such as Employee, the watchlist) is told to the person tracker
//    (people.js knownFace), which names the person it follows there in the AI's prompt: staff at work is not theft.
// Each site is independent: a person belongs to one site (person.siteId) and is matched only against faces seen or
// enrolled in that site, is numbered by that site's own count (nextNum: every site's first person is Person #1) and
// has their pictures in that site's own folder (fileOf). The face settings are one set for every site (db.js
// shareFaces); a site's own are its switch and its cameras. The worker threads are shared.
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
import { siteDir, storedPath, STORAGE_DIR, DATA_DIR, FACE_DAYS } from './config.js'; // the folders are live: they follow a storage move, so read them at call time
import { follow } from './stream.js';
import { motionScore } from './motion.js';
import { broadcast, notifyAlert } from './events.js';
import { saveFrame, makeAlert } from './alerts.js';
import { writeFileAtomic, removeStored, moveFolder } from './storage.js';
import { MODELS, ensureModel, engineCache, dropRetiredModels } from './models.js';
import { knownFace } from './people.js';

const MAX_TEMPLATES = 12;   // signatures kept per person (different angles and light)
const NEW_TEMPLATE_BELOW = 0.8; // a recognized face this different from what we have is worth keeping
const MAX_SIGHTINGS = 300;
const QUALITY_MARGIN = 0.1; // a clear face (one to recognize people by) needs this much more detector confidence
const MIN_FRONTAL = 0.4;    // ...and to be turned no further than this from the camera (face-worker.js faceShape)
// The same face from one frame to the next (tracks): a face about where one was on the same camera's last frames
// (within TRACK_FRAMES frame intervals, at least TRACK_MIN_MS, as the workers do not always keep up with the frame
// rate; frames the worker skipped because nothing moved keep the faces where they were) is that person at a similarity of TRACK_MIN_SIM, below what a match needs: the face turned or blurred, the
// person did not change. Such a face is a sighting only: it never becomes one of the person's signatures, so a wrong
// track cannot change who they look like. On MOBIL's 2,331 entries (2026-12-18) 63% of the pairs of entries of one
// person were made on one camera within 10 s of each other or at the same time.
const TRACK_FRAMES = 2.5, TRACK_MIN_MS = 2500, TRACK_MIN_SIM = 0.2;
// How blurred a face picture is (face-worker.js blurOf, 0 sharp to 1). Measured on MOBIL's 2,331 face pictures
// (2026-12-18): above BLUR_MAX (the blurriest quarter) faces are smeared by motion or zoomed up from a few pixels, and
// 3 in 4 of them were people never seen again: such a face is not a clear one (good), so it never becomes a
// signature anyone is recognized by; unmatched, it starts an unclear person (recognize).
// In picture choice (quality) a face counts in full up to BLUR_CLEAR and a fifth at BLUR_MAX and over.
const BLUR_CLEAR = 0.6, BLUR_MAX = 0.72;

const state = { status: 'off', error: '', errorAt: 0, startedAt: 0 };
// What the engine did for each site since the server started (the Faces page's status line is one site's: a site set
// up a minute ago showed the frames and faces of the others): siteId -> { frames: read, skipped: not read as nothing
// moved, late: thrown away unread because the threads did not keep up, detections: faces found, small: faces under
// the smallest size, lastFaceAt }.
const counts = new Map();
const countOf = siteId => counts.get(siteId) || counts.set(siteId, { frames: 0, skipped: 0, late: 0, detections: 0, small: 0, lastFaceAt: 0 }).get(siteId);
// Worker threads. One frame read costs about 100-250 ms of one core (JPEG decode and image work in JavaScript; the
// models themselves take about 50 ms); a frame in which nothing moved costs nothing (onFrame).
let pool = [], starting = null, seq = 0, lastWork = 0;   // pool: [{ w, ready, busy }]
// One pool for the whole server: the face settings' "workers" (the same in every site, db.js shareFaces), else automatic.
const poolSize = () => Math.min(8, Math.max(0, ...db.sites.map(s => siteSettings(s.id).faces.workers || 0)) || Math.max(1, Math.min(4, Math.round(os.availableParallelism() / 4))));
const facesOf = cam => siteSettings(cam.siteId).faces;
// A frame in which under STILL_PCT % of the picture changed since the last one read is not read, and a still scene
// is read again every STILL_RECHECK_MS. A face that turns or nods changes only a few of the grid's cells, and a
// customer standing still at the counter gives the clearest faces: at 1.5 % and 10 s (until 2026-12-18) four of five
// frames were skipped. Checked here on the grey picture ffmpeg makes of every frame (stream.js PROFILES gray: the
// motion grid), so a still frame is never decoded; a frame that comes without one (a camera read by snapshots) is read.
const STILL_PCT = 0.4, STILL_RECHECK_MS = 3000;
const scenes = new Map();         // camId -> { grid, at }: the last frame sent on to be read
// Frames waiting for a thread, by camera, oldest first. A person walks through a door in two or three seconds: with
// only the newest frame kept (until 2026-12-21) a thread busy for half a second threw the frames with their face
// away. WAIT_MAX frames wait per camera (3 s at 4 a second); past that the oldest goes, and is counted (late): the
// Faces page then says the server does not keep up.
const WAIT_MAX = 12;
const waiting = new Map();        // camId -> [{ jpeg, t: when it came }]
const reading = new Map();        // camId -> its frames in the threads now, the oldest first: read side by side, recognized in their order (onMessage)
const jobs = [];                  // photos: uploaded ones before the cameras' frames, saved pictures read again (low) after them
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
// unmerged unknown entry, and that duplicate must never hide a watchlist match. An unclear person is nobody's
// match: their signature is of a face too blurred or turned to tell people apart by.
function bestMatch(emb, skip, threshold, siteId) {
  let best = null, sim = -1, watched = null, wsim = -1;
  for (const p of faceDb.people) {
    if (p.siteId !== siteId || p.unclear || skip?.has(p.id)) continue;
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
      pool = slots;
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
  terminatePool(); reading.clear();
  for (const [id, j] of inFlight) { j.reject?.(new Error(msg)); inFlight.delete(id); }
  while (jobs.length) jobs.shift().reject(new Error(msg));
}
function stopEngine() {
  if (!pool.length) return;
  terminatePool(); state.status = 'off'; reading.clear();
  for (const [id, j] of inFlight) { j.reject?.(new Error('Face recognition was stopped')); inFlight.delete(id); }
}

// A camera's frame as it comes (stream.js follow), with ffmpeg's grey picture of it when there is one: not read
// when nothing moved since the last one read (the faces are where they were: their tracks go on), else it waits
// for a thread.
function onFrame(camId, jpeg, gray) {
  const cam = db.cameras.find(c => c.id === camId), t = Date.now(); if (!cam) return;
  if (gray) {
    const prev = scenes.get(camId);
    if (prev && t - prev.at < STILL_RECHECK_MS && motionScore(prev.grid, gray) < STILL_PCT) { countOf(cam.siteId).skipped++; for (const k of tracks.get(camId) || []) k.t = t; return; }
    scenes.set(camId, { grid: gray, at: t });
  }
  const q = waiting.get(camId) || waiting.set(camId, []).get(camId);
  q.push({ jpeg, t });
  if (q.length > WAIT_MAX) { q.shift(); if (state.status === 'ready') countOf(cam.siteId).late++; } // while the engine starts nothing is read yet: not its threads' doing
  pump();
}
// The camera whose oldest waiting frame came first.
function nextCamera() {
  let id = '', at = Infinity;
  for (const [camId, q] of waiting) if (q.length && q[0].t < at) { id = camId; at = q[0].t; }
  return id;
}
// Give every idle thread its next piece of work: an uploaded photo first, then the frame that waited longest, then
// a saved picture to read again (remakeSignatures: the cameras never wait for it).
function pump() {
  const optsOf = siteId => { const f = siteSettings(siteId).faces; return { minFacePx: f.minFacePx, detectScore: f.detectScore }; };
  for (const slot of pool) {
    if (!slot.ready || slot.busy) continue;
    let msg, job;
    const photo = jobs.findIndex(j => !j.low), camId = photo < 0 ? nextCamera() : '';
    if (photo >= 0 || (!camId && jobs.length)) { job = jobs.splice(Math.max(0, photo), 1)[0]; msg = { type: 'image', pad: !!job.pad }; }
    else if (camId) {
      const { jpeg, t } = waiting.get(camId).shift();
      job = { camId, jpeg, t, siteId: db.cameras.find(c => c.id === camId)?.siteId }; msg = { type: 'frame', camId };
      (reading.get(camId) || reading.set(camId, []).get(camId)).push(job);
    } else break;
    const id = ++seq, ab = job.jpeg.buffer.slice(job.jpeg.byteOffset, job.jpeg.byteOffset + job.jpeg.length);
    inFlight.set(id, job); slot.busy = true; lastWork = Date.now();
    slot.w.postMessage({ ...msg, id, jpeg: ab, opts: optsOf(job.siteId) }, [ab]);
  }
}

// A thread's answer. A camera's frames are read by several threads at once (one camera at a door keeps up with its
// 4 frames a second that way), and their faces are recognized in the frames' own order: who a face is depends on
// the faces of the frame before (tracks), so an answer waits for those of the camera's earlier frames.
function onMessage(slot, m) {
  if (m.type !== 'result') return;
  const job = inFlight.get(m.id); inFlight.delete(m.id); slot.busy = false;
  try {
    if (job?.resolve) { m.error ? job.reject(new Error(m.error)) : job.resolve(m); }
    else if (job) {
      job.r = m;
      const q = reading.get(job.camId) || [];
      while (q[0]?.r) frameRead(q.shift());
    }
  } catch (e) { console.warn('[faces]', e.message); }
  pump();
}
function frameRead(job) {
  const m = job.r;
  if (m.error) { state.error = m.error; return; }
  if (!follows.has(job.camId)) return; // a camera that stopped being watched while its frame was read
  const n = countOf(job.siteId); n.frames++; n.small += m.small || 0;
  const ci = camInfo.get(job.camId) || { faces: 0 };
  camInfo.set(job.camId, { ...ci, w: m.width, h: m.height, faces: ci.faces + m.faces.length, at: Date.now() });
  if (m.faces.length) recognize(job, m);
}

// A photo's faces (face-worker.js 'image'). pad: the photo is a saved face picture; low: it is read when no camera's
// frame waits (an uploaded photo goes before them).
const photoFaces = (jpeg, siteId, { pad = false, low = false } = {}) => new Promise((resolve, reject) => { jobs.push({ jpeg, resolve, reject, siteId, pad, low }); if (starting) starting.then(pump); else pump(); });

// Upgrade to InsightFace's recognizer (2026-12-21): a person whose signatures are another model's (SIG_LEN numbers
// each now; the old model's were 128) gets new ones from their saved face pictures: the cover, then the best
// pictures of their sightings, REMAKE_PICS at most. A person the operator added from a photo keeps the cover's as a
// pinned one. A person in none of whose pictures the new detector finds a face is left without a signature: they
// match nothing until a photo is added, and an unknown one goes with their last sighting (cleanup). Runs when the
// engine starts and does nothing once everyone is done. The cameras' frames go first (pump: on MOBIL's 4,006 people
// it took over an hour, 2026-12-21, and until then the cameras waited for it: every customer of that hour was
// missed). A face of someone whose saved entry has no new signature yet starts a new entry meanwhile, to merge by
// hand. remaking: { done, total } while it runs.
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
        const r = await photoFaces(fs.readFileSync(fileOf(p, pic.file)), p.siteId, { pad: true, low: true });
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
// A person's pictures are in their site's own images folder (config.js siteDir), in faces/<person id>/; a record
// keeps the path in that folder (faces/<person id>/<name>.jpg), and the person's site says which site's it is.
const fileOf = (p, r) => storedPath(p.siteId, 'images', r);
const personDir = p => fileOf(p, `faces/${p.id}`);
const rel = (p, file) => path.relative(siteDir(p.siteId, 'images'), file).split(path.sep).join('/');
// unique: an existing crop is never overwritten (/frames is cached as immutable); a taken name gets -1, -2...
const writeCrop = (p, name, jpeg) => rel(p, writeFileAtomic(path.join(personDir(p), name), jpeg, { unique: true }));
const removeFile = (p, r) => { if (r) removeStored(fileOf(p, r)); };
// Cover image: the best face so far (a new file name each time: /frames is cached as immutable).
function setCover(p, thumb, q, t) {
  if (p.coverQ != null && q <= p.coverQ) return;
  const old = p.cover; p.cover = writeCrop(p, `cover-${t}.jpg`, thumb); p.coverQ = q; p.coverT = t;
  if (old && old !== p.cover && !p.sightings.some(s => s.thumb === old)) removeFile(p, old);
}
function addTemplate(p, emb, t, pinned = false) {
  p.templates.push({ t, e: toB64(emb), pinned });
  while (p.templates.length > MAX_TEMPLATES) {
    const i = p.templates.findIndex(x => !x.pinned); if (i < 0) break;
    p.templates.splice(i, 1);
  }
  vecCache.delete(p.id); // the list changed, also when it is as long as before (one in, the oldest out)
}
// Each site numbers its own people from 1 (owner, 2026-12-21: "Maintain independent person numbering and
// identification for each site"): faceDb.seqs[siteId] is the number the site's last new person got. A number is the
// site's alone: Person #12 of one site and of another are two people.
const nextNum = siteId => ((faceDb.seqs ||= {})[siteId] = (faceDb.seqs[siteId] || 0) + 1);
// People who came into a site from another one (one site moved into another, api.js) get that site's next numbers.
export function renumber(people) { for (const p of [...people].sort((a, b) => a.num - b.num)) p.num = nextNum(p.siteId); saveFaces(); }
function newPerson(t, fields = {}) {
  const p = { id: 'f_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12), num: 0, name: '', list: '', note: '', watch: false, severity: 'critical',
    createdAt: t, firstSeen: 0, lastSeen: 0, count: 0, cover: '', coverQ: null, lastAlert: 0, templates: [], sightings: [], ...fields };
  p.num = nextNum(p.siteId); // its own site's next number, whatever the fields brought (a copy of a person: splitBySite)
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

// The unclear person this face is: one seen in the site within the visit gap (the face settings' sightingGapSec)
// whose signature this one matches as closely as a person's must. Within one visit the signatures of blurred faces
// do tell people apart: measured on InsightFace's test picture (2026-12-21, its 6 people 16-36 px wide in 15
// compressed 1280x720 frames, the 59 faces that were not clear), two faces of one person were 0.45 alike or more in
// 11 of 12 pairs, two of different people at most 0.27. So a customer walking in is one entry, not one per frame.
function unclearNear(emb, t, f, siteId, used) {
  let best = null, sim = f.matchThreshold;
  for (const p of faceDb.people) {
    if (!p.unclear || p.siteId !== siteId || used.has(p.id) || t - p.lastSeen > f.sightingGapSec * 1000) continue;
    const d = simTo(emb, p);
    if (d >= sim) { sim = d; best = p; }
  }
  return best && { person: best, sim };
}
// A sighting of p on a camera (cam: its id and siteId): frames t..last (n of them), their best picture (thumb, a
// JPEG) and its quality q. The same visit as the camera's last sighting of p when it began within the site's gap
// of it, else a new one. Returns true when the person's card on the pages changed: a new visit, or a better picture
// of this one (the picture a page shows is deleted then: until 2026-12-21 the card showed a broken picture).
function see(p, cam, f, { t, last = t, n = 1, thumb, q, sim }) {
  const was = p.sightings.find(s => s.camId === cam.id), near = Math.round(sim * 100) / 100, fresh = !(was && t - was.last < f.sightingGapSec * 1000);
  let shown = fresh;
  if (!fresh) {
    was.t = Math.min(was.t, t); was.last = Math.max(was.last, last); was.n = (was.n || 1) + n;
    if (q > was.q) { removeFile(p, was.thumb); was.thumb = writeCrop(p, `${was.t}-${last}.jpg`, thumb); was.q = q; was.sim = near; shown = true; }
  } else {
    p.sightings.unshift({ t, last, n, camId: cam.id, siteId: cam.siteId, thumb: writeCrop(p, `${t}.jpg`, thumb), q, sim: near });
    p.count++;
    for (const s of p.sightings.splice(MAX_SIGHTINGS)) removeFile(p, s.thumb);
  }
  if (!p.firstSeen || t < p.firstSeen) p.firstSeen = t;
  p.lastSeen = Math.max(p.lastSeen, last);
  setCover(p, thumb, q, last);
  return shown;
}
// An unclear person turned out to be p (a clear face of the same visit): their sightings become p's, each joined to
// p's own of that camera and visit, and the entry goes. Their signature goes with it: p is never recognized by it.
function takeOver(p, unclear, f) {
  for (const s of [...unclear.sightings].reverse()) {
    try { see(p, { id: s.camId, siteId: s.siteId }, f, { ...s, thumb: fs.readFileSync(fileOf(unclear, s.thumb)) }); } catch { /* its picture is missing: p has their own */ }
  }
  p.sightings.sort((a, b) => b.t - a.t);
  for (const list of tracks.values()) for (const k of list) if (k.id === unclear.id) k.id = p.id;
  removePerson(unclear);
}

export function recognize(job, r) { // exported for test/faces.test.js; frames come through onMessage
  const cam = db.cameras.find(c => c.id === job.camId); if (!cam) return;
  const f = facesOf(cam), t = job.t, used = new Set(), changed = new Set(), here = [];
  const n = countOf(cam.siteId); n.detections += r.faces.length; n.lastFaceAt = t;
  for (const face of [...r.faces].sort((a, b) => b.score - a.score)) {
    const emb = face.emb instanceof Float32Array ? face.emb : new Float32Array(face.emb);
    // A clear face: sure, facing the camera and sharp enough to recognize a person by.
    const good = face.score >= Math.min(0.95, f.detectScore + QUALITY_MARGIN) && (face.frontal ?? 1) >= MIN_FRONTAL && (face.blur ?? 0) <= BLUR_MAX;
    let { person: p, sim } = bestMatch(emb, used, f.matchThreshold, cam.siteId);
    const tracked = trackOf(cam, face.box, t, used), ts = tracked ? simTo(emb, tracked) : -1, stays = ts >= TRACK_MIN_SIM ? tracked : null;
    if (p && sim >= f.matchThreshold) {
      // Someone known by their face: the unclear entry this face made a moment ago (it was here, or it matches) is theirs.
      const u = stays?.unclear ? stays : unclearNear(emb, t, f, cam.siteId, used)?.person;
      if (u && u !== p) { takeOver(p, u, f); changed.add(p); }
    } else if (stays) { p = stays; sim = ts; }
    else {
      const u = unclearNear(emb, t, f, cam.siteId, used);
      if (u) ({ person: p, sim } = u);
      // Nobody known: a new person. From a face that is not clear, an unclear one: the customer is on the Faces page
      // with this picture, and nobody is matched to it (bestMatch).
      else { p = newPerson(t, { siteId: cam.siteId, ...(!good && { unclear: true }) }); sim = 1; }
    }
    // An unclear person's first clear face: a person like any other from here on, known by this face's signature alone.
    if (p.unclear && good) { delete p.unclear; p.templates = []; vecCache.delete(p.id); changed.add(p); }
    used.add(p.id); here.push({ id: p.id, box: face.box, t });
    // Someone the operator named: the person tracker names the person this face belongs to in the AI's prompt.
    if (!unknown(p)) knownFace(cam.id, t, [face.box[0] / r.width, face.box[1] / r.height, face.box[2] / r.width, face.box[3] / r.height], whoOf(p));
    if (see(p, cam, f, { t, thumb: Buffer.from(face.thumb), q: quality(face), sim })) changed.add(p);
    // Signatures: an unclear person keeps the one of the face that started them (their track and look-alikes go by
    // it); anyone else gets a clear face's when they have none, or when it matched but shows them differently.
    if (p.unclear ? !p.templates.length : good && (p.templates.length === 0 || (sim >= f.matchThreshold && sim < NEW_TEMPLATE_BELOW))) addTemplate(p, emb, t);
    if (p.watch && sim >= f.matchThreshold && t - (p.lastAlert || 0) >= f.alertCooldownSec * 1000) alertFor(p, cam, job, r, face, sim);
  }
  // The faces of this frame, and those of the last frames not seen again yet (a face the detector missed once).
  tracks.set(cam.id, [...here, ...(tracks.get(cam.id) || []).filter(k => t - k.t <= trackGap(cam) && !used.has(k.id))]);
  saveFaces();
  for (const p of changed) if (faceDb.people.includes(p)) broadcast('face', personView(p));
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
  for (const [id, un] of follows) if (!want.has(id)) { un(); follows.delete(id); waiting.delete(id); scenes.delete(id); camInfo.delete(id); tracks.delete(id); }
  for (const id of want) if (!follows.has(id)) follows.set(id, follow(id, 'face', (jpeg, gray) => onFrame(id, jpeg, gray)));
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
    for (const s of old) removeFile(p, s.thumb);
    if (old.length) { p.sightings = p.sightings.filter(s => s.last >= cutoff); gone += old.length; }
    if (!unknown(p)) continue;
    if (!p.sightings.length) { removePerson(p); continue; }
    if (p.cover && (p.coverT ?? Number(/cover-(\d+)/.exec(p.cover)?.[1] || 0)) < cutoff) {
      const s = p.sightings.reduce((a, b) => ((b.q ?? 0) > (a.q ?? 0) ? b : a));
      try { const jpeg = fs.readFileSync(fileOf(p, s.thumb)); p.coverQ = null; setCover(p, jpeg, s.q ?? 0, s.last); } catch { /* its picture is missing: keep the cover */ }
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
// watchlist it had. Copies get their own crop files, as removePerson deletes a person's folder. Such a person's
// pictures are where every site's were then (the storage folder's images/faces/, `was`); they go to the folder of
// the site the person stays in.
function splitBySite() {
  const loose = faceDb.people.filter(p => !p.siteId);
  if (!loose.length || !db.sites.length) return;
  const known = new Set(db.sites.map(s => s.id)), was = r => path.join(STORAGE_DIR, 'images', r);
  const copyFile = (r, to) => { if (!r) return r; const dst = path.join(personDir(to), path.basename(r)); try { fs.mkdirSync(personDir(to), { recursive: true }); fs.copyFileSync(was(r), dst); return rel(to, dst); } catch { return ''; } };
  for (const p of loose) {
    const seen = [...new Set(p.sightings.map(s => s.siteId).filter(id => known.has(id)))];
    const sites = p.watch || p.name || p.source === 'photo' ? [...new Set([...seen, ...db.sites.map(s => s.id)])] : seen.length ? seen : [db.sites[0].id];
    const all = p.sightings;
    const own = id => all.filter(s => s.siteId === id || (id === sites[0] && !known.has(s.siteId)));
    for (const id of sites.slice(1)) {
      const c = newPerson(p.createdAt, { ...structuredClone({ ...p, sightings: [] }), id: 'f_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12), siteId: id });
      c.sightings = own(id).map(s => ({ ...s, thumb: copyFile(s.thumb, c) }));
      c.cover = copyFile(p.cover, c); c.count = c.sightings.length;
      c.firstSeen = c.sightings.at(-1)?.t || 0; c.lastSeen = latestSighting(c)?.last || 0; c.lastAlert = 0;
      for (const s of own(id)) if (s.thumb) removeStored(was(s.thumb));
    }
    p.siteId = sites[0]; p.sightings = own(sites[0]);
    moveFolder(was(`faces/${p.id}`), personDir(p));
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
  const wanted = new Set(people.flatMap(p => refs(p).map(r => fileOf(p, r)))), where = new Map(), dirs = d => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  for (const faces of db.sites.map(x => path.join(siteDir(x.id, 'images'), 'faces'))) for (const d of dirs(faces)) if (d.isDirectory()) for (const f of fs.readdirSync(path.join(faces, d.name))) {
    const full = path.join(faces, d.name, f);
    if (!wanted.has(full)) { if (!where.has(f)) where.set(f, []); where.get(f).push(full); }
  }
  let moved = 0, lost = 0;
  const bring = (p, r) => {
    const want = fileOf(p, r);
    if (fs.existsSync(want)) return r;
    const from = (where.get(path.basename(r)) || []).find(x => fs.existsSync(x));
    try { if (!from) throw new Error(); fs.mkdirSync(path.dirname(want), { recursive: true }); fs.renameSync(from, want); moved++; return r; } catch { lost++; return ''; }
  };
  for (const p of old.people) {
    p.sightings = p.sightings.filter(s => (s.thumb = s.thumb && bring(p, s.thumb)));
    if (p.cover && !(p.cover = bring(p, p.cover))) {
      const s = [...p.sightings].sort((a, b) => (b.q ?? 0) - (a.q ?? 0))[0];
      p.coverQ = null;
      if (s) try { setCover(p, fs.readFileSync(fileOf(p, s.thumb)), s.q ?? 0, s.last); } catch { /* no picture left */ }
    }
  }
  faceDb.people = people; if (faceDb.seq !== undefined) faceDb.seq = Math.max(faceDb.seq, old.seq || 0); faceDb.qualityV = old.qualityV; faceDb.restored = path.basename(file);
  vecCache.clear(); tracks.clear();
  saveFaces();
  console.log(`[faces] Restored ${old.people.length} people from ${faceDb.restored} (undoing the automatic merges of 1.0.54-1.0.55), kept ${added.length} seen since; ${moved} pictures moved back, ${lost} missing.`);
}

// Upgrade from one count of people for the whole server (faceDb.seq) to each site's own (nextNum; runs once). The
// site the shared count began in, the one with the lowest number, keeps its people's numbers and counts on past
// every number the shared count gave out. Every other site's people are numbered again from 1, in the order they
// were first seen: AMOCO Rosedale's first person had been Person #3966, after MOBIL's 3,965. Then, at every start,
// no site's count is behind its people's numbers (people put back from a backup: restoreBeforeMerges).
export function numberBySite() {
  const by = new Map();
  for (const p of faceDb.people) (by.get(p.siteId) || by.set(p.siteId, []).get(p.siteId)).push(p);
  const seqs = faceDb.seqs ||= {}, top = list => list.reduce((m, p) => Math.max(m, p.num || 0), 0);
  if (faceDb.seq !== undefined) {
    const low = list => list.reduce((m, p) => Math.min(m, p.num || 0), Infinity), first = [...by].reduce((a, b) => (!a || low(b[1]) < low(a[1]) ? b : a), null)?.[0], again = [];
    for (const [siteId, list] of by) {
      if (siteId === first) { seqs[siteId] = Math.max(faceDb.seq || 0, top(list)); continue; }
      [...list].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.num - b.num).forEach((p, i) => { p.num = i + 1; });
      again.push(`${db.sites.find(x => x.id === siteId)?.name || siteId} (${list.length})`);
    }
    delete faceDb.seq; saveFaces();
    if (again.length) console.log(`[faces] Each site numbers its own people now. Numbered again from Person #1: ${again.join(', ')}.`);
  }
  for (const [siteId, list] of by) if ((seqs[siteId] || 0) < top(list)) { seqs[siteId] = top(list); saveFaces(); }
}

export function startFaces() {
  dropRetiredModels();
  splitBySite();
  restoreBeforeMerges();
  numberBySite();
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
    queue: [...waiting.values()].reduce((n, q) => n + q.length, 0) + jobs.length, faceDays: FACE_DAYS, remaking,
    people: people.length, watched: people.filter(p => p.watch).length, unclear: people.filter(p => p.unclear).length };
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
    lastCamId: s?.camId || '', last: s ? { t: s.last, camId: s.camId, thumb: s.thumb } : null, source: p.source || 'camera', unclear: !!p.unclear };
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
  if (!unknown(p)) delete p.unclear; // the operator says who this is: faces are matched to them from here on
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
  removeStored(personDir(p), { recursive: true });
  saveFaces();
}

export function removeSighting(p, t) {
  const s = p.sightings.find(x => x.t === t); if (!s) return false;
  removeFile(p, s.thumb); p.sightings = p.sightings.filter(x => x !== s); p.count = Math.max(0, p.count - 1);
  // The signature learned from that sighting goes too: it may have been someone else.
  p.templates = p.templates.filter(x => x.pinned || x.t < s.t || x.t > s.last);
  saveFaces();
  return true;
}

// Two entries of one site that are the same person: move everything of `src` into `dst`.
export function mergePeople(src, dst) {
  fs.mkdirSync(personDir(dst), { recursive: true });
  const move = r => {
    if (!r) return r;
    const from = fileOf(src, r), to = path.join(personDir(dst), path.basename(r));
    try { fs.renameSync(from, to); return rel(dst, to); } catch { return r; }
  };
  for (const s of src.sightings) s.thumb = move(s.thumb);
  dst.sightings = [...dst.sightings, ...src.sightings].sort((a, b) => b.t - a.t);
  for (const s of dst.sightings.splice(MAX_SIGHTINGS)) removeFile(dst, s.thumb);
  // An unclear entry's signature is not one to recognize the other by: it goes, unless both are unclear.
  if (src.unclear !== dst.unclear) { (src.unclear ? src : dst).templates = []; delete dst.unclear; }
  const pinned = [...dst.templates, ...src.templates].filter(x => x.pinned), rest = [...dst.templates, ...src.templates].filter(x => !x.pinned).sort((a, b) => a.t - b.t);
  // Every pinned one (an uploaded photo's) stays; the newest of the others fill what is left of MAX_TEMPLATES.
  dst.templates = [...pinned, ...rest.slice(rest.length - Math.max(0, MAX_TEMPLATES - pinned.length))];
  if ((src.coverQ ?? -1) > (dst.coverQ ?? -1)) { removeFile(dst, dst.cover); dst.cover = move(src.cover); dst.coverQ = src.coverQ; dst.coverT = src.coverT; } else removeFile(src, src.cover);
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
  if (p.unclear) { delete p.unclear; p.templates = []; } // a reference photo: known by it from here on
  addTemplate(p, emb, t, true);
  setCover(p, thumb, Math.max(quality(face), (p.coverQ ?? 0) + 1e-6), t); // an uploaded photo is the reference picture
  vecCache.delete(p.id);
  saveFaces();
  audit(person ? `Photo added to face: ${displayName(p)}` : `Face added to watchlist from a photo: ${displayName(p)}`);
  return p;
}
