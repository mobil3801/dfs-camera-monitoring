// The camera health service (README "Camera health"): whether each camera the server reads still shows what it should
// (analyzer.js reconcile: a camera the AI watches, one an active rule watches on a site whose AI is not set up, and one
// that reads plates), from its AI stream's frames (analyzer.js onFrame, onReaderFrame). It reads no stream but that one,
// the AI's own: a recorder allows a few connections only, and a store's internet connection carries every stream. Per
// camera:
//  - offline: no frame for OFFLINE_MS (the camera, its recorder or the way to it is down), also one that has sent none
//    since it was first watched. It is told since its last picture: this run's, else the one on record from before
//    the server started (seen, below), so a restart neither hides how long a camera has been down nor tells of it anew;
//  - slow: under SLOW_SHARE of its own usual frame rate for SLOW_MS (the recorder or the store's connection is
//    overloaded); never while the server itself takes only its keyframes (stream.js thinned);
//  - frozen: the same picture, byte for byte, for FROZEN_MS (a recorder repeats the last frame of a camera it lost: a
//    camera's own picture always has some noise);
//  - no picture: black, grey or one color (motion.js blankFrame: a "No video" screen) for BLANK_MS;
//  - blurred: its sharpness (cv.js healthOf: how much fine detail it shows) under BLUR of its usual for BLUR_MS (a dirty,
//    fogged or sprayed lens, or one knocked out of focus);
//  - moved: under MOVED of its usual outline (cv.js healthOf: its strongest edges) still where it was for MOVED_MS
//    (the camera was turned or covered). A new view that stays RELEARN_MS becomes its usual one.
// The usual sharpness and outline are learned per camera, by day and by night apart (an infrared picture has no color
// and looks nothing like the day's), from its pictures while nothing is wrong: from LEARN pictures on they count. They
// are kept in DATA_DIR/camera-health.json, so a restart does not learn them anew; with them, per camera, when its last
// picture came (seen) and when each problem was last told (told), written every SAVE_MS and when the server ends. A camera's picture is read about
// every LOOK_MS on the detector's threads (detector.js detect's health, at a low priority) while the detector runs for
// the person check, the person tracker or the plate reader: this service starts it for none of its own (the other
// checks go by the frames alone).
// A problem that begins is told to the site's notification channels (Settings → Notifications, from their minimum
// severity) and written to the audit log, at most every NOTICE_GAP_MS per camera and problem (one that comes and goes
// is told once), and so is the end of one that was told; while it lasts it is a warning on Admin Panel → System, which
// lists every camera's state. The server log has each one.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { db, audit } from './db.js';
import { writeFileAtomic } from './storage.js';
import { blankFrame } from './motion.js';
import { detect, detectorReady } from './detector.js';
import { sendNotice } from './events.js';
import { dur } from './people.js';
import { thinned } from './stream.js';
import { EDGE_W, EDGE_H } from './cv.js';
import { fmt, fmtHM, dayOf } from '../public/js/time.js';

const OFFLINE_MS = 120e3, SLOW_SHARE = 0.25, SLOW_MS = 300e3, FROZEN_MS = 120e3, BLANK_MS = 60e3;
const FPS_MS = 60e3, FPS_RATE = 0.02, FPS_LEARN = 60; // frames counted over a minute; the usual rate, from 60 ticks (10 min) on
const LOOK_MS = 60e3, LEARN = 30, KEEP = 60, USUAL = 0.75; // pictures read: about one a minute; the usual sharpness is the 75th percentile of the last KEEP
const BLUR = 0.35, BLUR_MS = 600e3, MOVED = 0.35, MOVED_MS = 600e3, RELEARN_MS = 2 * 3600e3, MIN_EDGES = 60;
const EDGE_RATE = 0.05;        // how much one picture adds to the usual outline (about the last 20 pictures)
const NIGHT_COLOR = 12;        // mean saturation (0-255) under this: an infrared night picture
const NOTICE_GAP_MS = 6 * 3600e3, TICK_MS = 10e3, SAVE_MS = 600e3, PER_TICK = 3;
// What each problem is called, how grave its notice is (as an alert's severity), and its words.
const KINDS = {
  offline: { name: 'Offline', severity: 'high', says: (c, p) => `${c} is offline: no picture from it since ${p.value === 'unread' ? `the server began reading it at ${when(p.since)} (when its last one came is not on record; ` : `${when(p.since)} (`}the camera, its recorder or the connection to it is down).` },
  frozen: { name: 'Frozen', severity: 'high', says: (c, p) => `${c} has shown the same picture since ${when(p.since)}: its recorder may be repeating the last frame of a camera it lost.` },
  blank: { name: 'No picture', severity: 'high', says: (c, p) => `${c} has shown no picture (black or one color) since ${when(p.since)}.` },
  moved: { name: 'View changed', severity: 'high', says: (c, p) => `${c}'s view has changed since ${when(p.since)}: only ${pct(p.value)} of its usual outline is where it was (the camera was turned, moved or covered).` },
  blurred: { name: 'Blurred', severity: 'medium', says: (c, p) => `${c}'s picture has been blurred since ${when(p.since)}: ${pct(p.value)} of its usual sharpness (a dirty, fogged or unfocused lens, or something on it).` },
  slow: { name: 'Slow', severity: 'low', says: (c, p) => `${c} has sent ${p.value.toFixed(2)} pictures a second since ${when(p.since)}, a fraction of its usual: its recorder or the store's connection may be overloaded.` }
};
// How long each condition holds before it is a problem (offline: at once, its wait is OFFLINE_MS).
const HOLD_MS = { offline: 0, slow: SLOW_MS, frozen: FROZEN_MS, blank: BLANK_MS, blurred: BLUR_MS, moved: MOVED_MS };
const pct = v => `${Math.round(v * 100)} %`;
// A moment as a notice says it: the time, with its day when that is not today ('Dec 20, 2:46 PM').
const when = t => dayOf(t) === dayOf() ? fmtHM(t) : fmt(t);
const file = () => path.join(DATA_DIR, 'camera-health.json');

const cams = new Map(); // camId -> see camOf
let saved = null, dirty = false, timer = null, saveTimer = null;
function learned() {
  if (!saved) { try { saved = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { saved = {}; } }
  return saved;
}
// A camera's usual look by day or by night: { n: pictures learned from, sharp: the last KEEP sharpness readings, map:
// the usual outline, 0-255 a pixel (how often an edge was there) }.
function usualOf(c, mode) {
  if (!c.usual[mode]) {
    const s = learned()[c.id]?.[mode];
    c.usual[mode] = s ? { n: s.n, sharp: s.sharp, map: Uint8Array.from(Buffer.from(s.map, 'base64')) } : { n: 0, sharp: [], map: new Uint8Array(EDGE_W * EDGE_H) };
  }
  return c.usual[mode];
}
// seen, told: its last picture and the last notice of each problem as the file has them, from before this run.
const camOf = (id, t = Date.now()) => cams.get(id) || cams.set(id, { id, since: t, lastAt: 0, seen: learned()[id]?.seen || 0, frames: [], fpsUsual: 0, fpsN: 0, jpeg: null, sameSince: 0, blankSince: 0, readAt: 0, reading: false, usual: {}, last: null, problems: {}, told: { ...learned()[id]?.told } }).get(id);

// ---------- what the analyzer gives it ----------
// A camera the server reads from now on (analyzer.js reconcile: by a worker or a reader): offline once it sends no
// frame for OFFLINE_MS.
export const watchHealth = (camId, t = Date.now()) => { camOf(camId, t); };
// One AI frame of a camera (its JPEG, the motion grid ffmpeg made of it: stream.js), taken at t.
export function healthFrame(camId, jpeg, grid, t = Date.now()) {
  const c = camOf(camId, t);
  c.frames.push(t); while (c.frames.length && t - c.frames[0] > FPS_MS) c.frames.shift();
  c.sameSince = c.jpeg && c.jpeg.equals(jpeg) ? c.sameSince || c.lastAt : 0;
  c.jpeg = jpeg; c.lastAt = t; dirty = true;
  if (grid) c.blankSince = blankFrame(grid) ? c.blankSince || t : 0;
}
// What the file keeps of a camera beside its usual look: when its last picture came, and its notices.
function keep(all, c) { if (c.lastAt || c.seen) { Object.assign(all[c.id] ||= {}, { seen: c.lastAt || c.seen, told: c.told }); dirty = true; } }
// The camera is no longer watched (analyzer.js reconcile): its state goes; its usual look, its last picture's time and
// its notices stay on record.
export function forgetHealth(camId) { const c = cams.get(camId); if (c) { keep(learned(), c); cams.delete(camId); } }

// ---------- the checks ----------
// What a picture read (detector-worker.js: cv.js healthOf) says, against the camera's usual look; then learned from
// when nothing is wrong. healthPicture: the same by the camera's id (the tests).
export const healthPicture = (camId, h, t = Date.now()) => notePicture(camOf(camId, t), h, t);
function notePicture(c, h, t) {
  const mode = h.color < NIGHT_COLOR ? 'night' : 'day', u = usualOf(c, mode), ready = u.n >= LEARN;
  const sorted = [...u.sharp].sort((a, b) => a - b), usual = sorted.length ? sorted[Math.floor((sorted.length - 1) * USUAL)] : 0;
  const sharpRatio = ready && usual > 0 ? h.sharp / usual : null;
  // The usual outline's edges (seen in most pictures), and how many of them this picture still has (near: its edges
  // widened by a pixel, so a camera that shakes a little matches).
  let edges = 0, kept = 0;
  for (let i = 0; i < u.map.length; i++) if (u.map[i] >= 128) { edges++; if (h.near[i]) kept++; }
  const view = ready && edges >= MIN_EDGES ? kept / edges : null;
  c.last = { t, mode, sharp: h.sharp, usual, sharpRatio, view, light: h.light, learned: u.n };
  hold(c, 'blurred', sharpRatio !== null && sharpRatio < BLUR, t, sharpRatio);
  hold(c, 'moved', view !== null && view < MOVED, t, view);
  // A view that has stayed changed this long is the camera's view now: learned anew from this picture.
  const moved = c.problems.moved;
  if (moved?.on && t - moved.since >= RELEARN_MS) {
    for (let i = 0; i < u.map.length; i++) u.map[i] = h.edges[i] ? 255 : 0;
    u.sharp = [h.sharp]; u.n = 1; dirty = true;
    end(c, 'moved', t, true);
    return;
  }
  if (['blurred', 'moved', 'blank', 'frozen'].some(k => c.problems[k]?.since)) return; // nothing learned from a picture that may be wrong
  for (let i = 0; i < u.map.length; i++) u.map[i] = Math.round(u.map[i] + ((h.edges[i] ? 255 : 0) - u.map[i]) * EDGE_RATE);
  u.sharp.push(h.sharp); if (u.sharp.length > KEEP) u.sharp.shift();
  u.n++; dirty = true;
}
// A condition of a camera that holds now or not (since: when it began): a problem once it has held its time, over
// when it no longer holds.
function hold(c, kind, holds, t, value = null, since = t) {
  const p = c.problems[kind] ||= { on: false, since: 0, value: null, told: false };
  if (!holds) { if (p.on) end(c, kind, t); p.since = 0; return; }
  p.since ||= since; p.value = value;
  if (!p.on && t - p.since >= HOLD_MS[kind]) begin(c, kind, t);
}
const camera = c => db.cameras.find(x => x.id === c.id);
const siteOf = cam => cam && db.sites.find(x => x.id === cam.siteId);
function begin(c, kind, t) {
  const p = c.problems[kind], cam = camera(c), text = KINDS[kind].says(cam?.name || 'A camera', p);
  p.on = true;
  console.warn('[camera health]', text);
  if (!cam) return;
  // Told of lately: the warning shows it meanwhile. One that began before that notice is the very problem it told of
  // (the server started anew in between): no second notice, and its end is told as that one's.
  if (t - (c.told[kind] || 0) < NOTICE_GAP_MS) { if (p.since <= c.told[kind]) p.told = true; return; }
  c.told[kind] = t; p.told = true; dirty = true;
  audit(text, 'system');
  const site = siteOf(cam);
  sendNotice(cam.siteId, { text: `[CAMERA] ${KINDS[kind].name}\n${site?.name || ''} · ${cam.name}\n${text}`, jpeg: ['blurred', 'moved', 'frozen'].includes(kind) ? c.jpeg : null, severity: KINDS[kind].severity, type: 'camera-health', body: { state: 'problem', problem: kind, camera: { id: cam.id, name: cam.name }, site: site && { id: site.id, name: site.name } } }).catch(() => {});
}
// A problem over (learnedAnew: a changed view that became the usual one).
function end(c, kind, t, learnedAnew = false) {
  const p = c.problems[kind], cam = camera(c), name = cam?.name || 'A camera';
  const text = learnedAnew ? `${name}'s changed view (since ${when(p.since)}) has stayed for ${dur(t - p.since)}: it is the camera's usual view from now on.`
    : `${name} is well again: ${KINDS[kind].name.toLowerCase()} from ${when(p.since)} for ${dur(t - p.since)}.`;
  console.log('[camera health]', text);
  if (p.told && cam) {
    audit(text, 'system');
    const site = siteOf(cam);
    sendNotice(cam.siteId, { text: `[CAMERA] ${learnedAnew ? 'View learned' : 'Back to normal'}\n${site?.name || ''} · ${cam.name}\n${text}`, severity: KINDS[kind].severity, type: 'camera-health', body: { state: learnedAnew ? 'learned' : 'well', problem: kind, camera: { id: cam.id, name: cam.name }, site: site && { id: site.id, name: site.name } } }).catch(() => {});
  }
  Object.assign(p, { on: false, since: 0, value: null, told: false });
}
// Every TICK_MS: each watched camera's stream checks, and the pictures due for a reading (a few a tick, the ones
// waiting longest first). healthTick: one tick at t (the tests).
function tick(t = Date.now()) {
  for (const c of cams.values()) {
    // Offline after OFFLINE_MS of this run's own reading; told since its last picture: this run's, else the one on
    // record from before the server started, else (none on record) since this run began reading it.
    const gone = t - (c.lastAt || c.since) >= OFFLINE_MS, last = c.lastAt || c.seen;
    hold(c, 'offline', gone, t, last ? null : 'unread', last || c.since);
    if (gone) continue; // the other checks wait for its frames
    // Its usual rate, from the minutes when nothing was wrong and the server took all its frames.
    const counted = t - c.since >= FPS_MS, fps = c.frames.filter(x => t - x <= FPS_MS).length / (FPS_MS / 1000), light = thinned(c.id);
    const slow = counted && !light && c.fpsN >= FPS_LEARN && fps < c.fpsUsual * SLOW_SHARE;
    hold(c, 'slow', slow, t, fps);
    if (counted && fps > 0 && !light && !c.problems.slow?.since) { c.fpsUsual = c.fpsN ? c.fpsUsual * (1 - FPS_RATE) + fps * FPS_RATE : fps; c.fpsN++; }
    hold(c, 'frozen', !!c.sameSince, t, null, c.sameSince);
    hold(c, 'blank', !!c.blankSince, t, null, c.blankSince);
  }
  if (!detectorReady()) return;
  const due = [...cams.values()].filter(c => c.jpeg && !c.reading && t - c.readAt >= LOOK_MS && t - c.lastAt < OFFLINE_MS && !c.problems.blank?.since && !c.problems.frozen?.since)
    .sort((a, b) => a.readAt - b.readAt).slice(0, PER_TICK);
  for (const c of due) {
    const was = c.readAt, at = c.lastAt;
    c.reading = true; c.readAt = t;
    detect(c.jpeg, 0, { low: true, health: true })
      .then(r => { if (r.health && cams.get(c.id) === c) notePicture(c, r.health, at); }, () => { c.readAt = was; }) // refused by a busy detector: again next tick
      .finally(() => { c.reading = false; });
  }
}
export const healthTick = tick;
function save() {
  if (!dirty) return;
  const all = learned();
  for (const c of cams.values()) {
    for (const [mode, u] of Object.entries(c.usual)) (all[c.id] ||= {})[mode] = { n: u.n, sharp: u.sharp, map: Buffer.from(u.map).toString('base64') };
    keep(all, c);
  }
  dirty = false;
  for (const id of Object.keys(all)) if (!db.cameras.some(x => x.id === id)) delete all[id]; // a camera that was deleted
  try { writeFileAtomic(file(), JSON.stringify(all)); } catch (e) { console.warn('[camera health] not saved:', e.message); }
}
export const saveHealth = save; // the tests
export function startCameraHealth() {
  if (timer) return;
  timer = setInterval(() => tick(), TICK_MS); timer.unref();
  saveTimer = setInterval(save, SAVE_MS); saveTimer.unref();
  process.on('exit', save);
}

// ---------- what it shows ----------
// Every watched camera's state, for Admin Panel → System (sees(siteId): whether the user has that site whole):
// [{ camId, name, siteId, state: 'ok' | 'learning' | 'problem', problems: [{ kind, name, since, text }], fps,
// lastAt (its last picture, also one from before the server started), sharpness (of its usual, 0-1), view (its usual outline kept, 0-1), mode ('day' | 'night'), light, learned }].
export function cameraHealth(sees = () => true, t = Date.now()) {
  const out = [];
  for (const c of cams.values()) {
    const cam = camera(c);
    if (!cam || !sees(cam.siteId)) continue;
    const problems = Object.entries(c.problems).filter(([, p]) => p.on).map(([kind, p]) => ({ kind, name: KINDS[kind].name, since: p.since, text: KINDS[kind].says(cam.name, p) }));
    // Learning: its usual look is learned from its pictures read; one not read yet is so while the detector runs (else
    // only its frames are checked, and it is well when they are).
    const l = c.last, learning = l ? l.learned < LEARN : detectorReady();
    out.push({ camId: c.id, name: cam.name, siteId: cam.siteId, state: problems.length ? 'problem' : learning ? 'learning' : 'ok', problems, fps: t - c.since >= FPS_MS ? Math.round(c.frames.filter(x => t - x <= FPS_MS).length / (FPS_MS / 1000) * 100) / 100 : null, lastAt: c.lastAt || c.seen,
      sharpness: l?.sharpRatio ?? null, view: l?.view ?? null, mode: l?.mode || null, light: l?.light ?? null, learned: l?.learned || 0 });
  }
  return out.sort((a, b) => (a.state === 'problem' ? 0 : 1) - (b.state === 'problem' ? 0 : 1) || a.name.localeCompare(b.name));
}
// The problems as the System tab's warnings (metrics.js), of the sites the user has whole.
export const healthWarnings = (sees = () => true) => cameraHealth(sees).flatMap(c => c.problems.map(p => p.text));
