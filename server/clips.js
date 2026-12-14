// Alert video clips, by the clip settings of the camera's site (db.js siteSettings: settings.clips, clipPlan below).
// Every camera that can raise an alert (AI on, or watched by face recognition) keeps a pre-roll buffer: the last
// seconds of its live stream that a clip starts before the alert (the shared 'main' or 'sub' pipeline of stream.js,
// so any source type works), plus LATENCY_MS because an alert is raised only after the AI looked at its frame. When
// an alert is raised (makeAlert, for every kind of alert) two videos are cut from one recording:
// - the alert clip: clipSeconds (15-30) of the incident, from preSeconds before the alert's frame; saved as soon as
//   its seconds are recorded, so the alert gets its video quickly;
// - the extended video (settings.clips.extended): extendedSeconds (45-60) around the same moment, the same time
//   added before and after the alert clip; the alert page's Extended video button plays it.
// ffmpeg encodes each to H.264 MP4, which plays in every browser. Frames reach the server unevenly (a busy DVR or PC
// sends them in bursts, or fewer than the stream's rate), so a video is laid on an even timeline first (evenFrames):
// it plays at the speed things happened. Files: <storage>/videos/<camId>/<t>.mp4 and <t>-full.mp4, written through
// storage.js (temporary file, then renamed; never over a file). Another alert on the same camera while it records
// joins that recording: it gets its own alert clip and shares the extended video, which stretches to cover it (by
// at most one alert clip's length). A video that came out shorter than asked, has a hole where the camera's stream
// stalled, or starts after the alert's moment says so in the alert's log (saveCut's note, saveShort). An alert with no
// video in its own seconds gets the video the recording does have (finish); only with none at all the clip fails,
// and the error says why (noVideo).
// alert.clip = { status: recording | saved | failed | deleted, file (relative to the videos folder), seconds, error,
// marks: [{ s, objects }], extended: { file, seconds, marks } }: marks = the camera's marks while it recorded
// (track.js: the AI's marks, tracked ones such as cash where they were at that moment), s = seconds into that video;
// the alert page draws them as it plays.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { FFMPEG as ffmpegPath } from './config.js';
import { db, saveDb, siteSettings } from './db.js';
import { VIDEOS_DIR, CLIP_DAYS_LOCK } from './config.js';
import { follow, PROFILES, cameraStatus } from './stream.js';
import { tempPath, commitTemp } from './storage.js';
import { broadcast } from './events.js';
import { marksBetween } from './track.js';
import { faceCameraIds } from './faces.js';

const MAX_MARKS = 600;               // mark snapshots stored with one clip (5 a second for two minutes)

const MAX_RECORDING = 4;             // cameras recording at the same time (CPU and memory guard)
const MAX_TOTAL_MS = 60000;          // a recording stretched by further alerts runs at least this long from its first frame
const MAX_BYTES = 400e6;             // frames kept in memory for one clip
const LATENCY_MS = 120000;           // an alert can be raised this long after its frame (AI call, second look: 35-66 s seen, and the frame of a look can be 30 s old: analyzer.js PEAK_MAX_MS)
const MAX_BUFFER_BYTES = 450e6;      // pre-roll kept in memory per camera (the main stream's lead + LATENCY_MS: ~3.6 MB a second); a stream too big for it is kept at fewer pictures a second (reconcileBuffers)
const MAX_BUFFERS_BYTES = 2e9;       // ... and for all cameras together: each buffer gets an equal share of it
const CRF = 20;                      // H.264 quality (lower = sharper and bigger; clips are kept on local storage)
const ENCODE_TIMEOUT_MS = 120000;
const recording = new Map();         // camId -> { from, until, plan, stream, alerts, frames, bytes, cuts, shorts }
const buffers = new Map();           // camId -> { stream, stop, frames: [{ t, jpeg }], bytes }

const clipsOf = cam => siteSettings(cam.siteId).clips;
const clipStream = cam => clipsOf(cam).stream === 'main' ? 'main' : 'sub';
// A site's clip settings as times in ms. pre: the alert clip starts this long before the alert's frame; len: its
// length; ext: the extended video's length (0 = none); lead: a recording starts this long before the alert's frame
// (the extended video adds the same time before and after the alert clip).
export function clipPlan(c) {
  const len = c.clipSeconds * 1000, pre = Math.min(c.preSeconds * 1000, len), ext = c.extended ? Math.max(c.extendedSeconds * 1000, len) : 0;
  return { pre, len, ext, lead: ext ? pre + (ext - len) / 2 : pre };
}
// Keep a pre-roll buffer for every camera that can raise an alert; stop the others. Runs every 5 s.
function reconcileBuffers() {
  const faces = new Set(faceCameraIds()), want = new Map(); // camId -> the stream its site's clips use
  for (const x of db.cameras) {
    const c = clipsOf(x);
    if (c.enabled && clipPlan(c).lead > 0 && x.enabled !== false && (x.ai?.enabled || faces.has(x.id))) want.set(x.id, clipStream(x));
  }
  for (const [id, b] of buffers) if (want.get(id) !== b.stream) { b.stop(); buffers.delete(id); }
  for (const [id, stream] of want) if (!buffers.has(id)) {
    const b = { stream, frames: [], bytes: 0, thin: false };
    b.stop = follow(id, stream, jpeg => {
      const cam = db.cameras.find(x => x.id === id), now = Date.now(), keep = (cam ? clipPlan(clipsOf(cam)).lead : 0) + LATENCY_MS, keepFrom = now - keep;
      const cap = Math.min(MAX_BUFFER_BYTES, MAX_BUFFERS_BYTES / (buffers.size || 1));
      // The buffer must reach back to the alert's moment. When the stream is too big for that (many cameras on the
      // main stream), fewer pictures a second are kept, so that the whole time still fits: a clip's first seconds
      // are then less smooth (evenFrames repeats a picture), which beats a clip that starts after the incident.
      const gap = b.frames.length ? keep * 1.1 * (b.bytes / b.frames.length) / cap : 0;
      if (gap && now - b.frames.at(-1).t < gap) {
        if (!b.thin) { b.thin = true; console.warn(`[clips] ${cam?.name || id}: the pre-roll of the ${stream} stream does not fit in memory at full rate; keeping a picture every ${Math.round(gap)} ms`); }
        return;
      }
      b.frames.push({ t: now, jpeg }); b.bytes += jpeg.length;
      while (b.frames.length && (b.frames[0].t < keepFrom || b.bytes > cap)) {
        if (b.frames[0].t >= keepFrom && !b.cut) { b.cut = true; console.warn(`[clips] ${cam?.name || id}: the pre-roll is over its memory share; it reaches back ${Math.round((now - b.frames[0].t) / 1000)} s of ${Math.round(keep / 1000)} s`); }
        b.bytes -= b.frames.shift().jpeg.length;
      }
    });
    buffers.set(id, b);
  }
}

const update = (alert, clip, msg) => {
  alert.clip = { ...alert.clip, ...clip };
  if (msg) alert.log.push({ t: Date.now(), msg });
  saveDb(); broadcast('alert-update', alert);
};

// An alert's own clip inside a recording: from pre before its frame (or where the recording begins), len long.
const shortFrom = (rec, a) => Math.max(a.time - rec.plan.pre, rec.from);
const shortTo = (rec, a) => shortFrom(rec, a) + rec.plan.len;

// Start (or join) the recording for a new alert. Never throws: a clip is never worth losing the alert.
export function recordClip(alert) {
  try {
    const cam = db.cameras.find(x => x.id === alert.camId), c = cam && clipsOf(cam);
    if (!cam || !c.enabled || cam.enabled === false) return;
    const cur = recording.get(cam.id);
    if (cur) {
      cur.alerts.push(alert);
      cur.until = Math.min(cur.from + Math.max(MAX_TOTAL_MS, cur.plan.ext + cur.plan.len), Math.max(cur.until, shortTo(cur, alert)));
      return update(alert, { status: 'recording' }, 'Recording video clip (joined the recording already running)');
    }
    if (recording.size >= MAX_RECORDING) return update(alert, { status: 'failed', error: 'Too many clips were recording at once.' }, 'No video clip: too many clips recording at once');
    const plan = clipPlan(c), rec = { plan, alerts: [alert], frames: [], bytes: 0, stream: clipStream(cam), cuts: [], shorts: new Map() };
    // Pre-roll: what the buffer holds from `lead` before the alert's frame (its pipeline is the one followed below,
    // so the live frames continue where the buffer ends).
    const wanted = alert.time - plan.lead;
    for (const f of buffers.get(cam.id)?.frames || []) if (f.t >= wanted) { rec.frames.push(f); rec.bytes += f.jpeg.length; }
    rec.from = rec.frames[0]?.t ?? Date.now();
    rec.until = plan.ext ? rec.from + plan.ext : shortTo(rec, alert);
    recording.set(cam.id, rec);
    update(alert, { status: 'recording' }, `Recording a video clip (${plan.len / 1000} s${plan.ext ? `, extended video ${plan.ext / 1000} s` : ''})`);
    const stop = follow(cam.id, rec.stream, jpeg => {
      if (Date.now() > rec.until || rec.bytes + jpeg.length > MAX_BYTES) return;
      rec.frames.push({ t: Date.now(), jpeg }); rec.bytes += jpeg.length;
    });
    const timer = setInterval(() => {
      const now = Date.now(), over = now > rec.until || rec.bytes >= MAX_BYTES;
      // Each alert's clip is saved as soon as its seconds are in, while the extended video goes on recording.
      for (const a of rec.alerts) if (!rec.shorts.has(a) && (over || now > shortTo(rec, a))) rec.shorts.set(a, saveShort(cam.id, rec, a));
      if (!over) return;
      clearInterval(timer); stop(); recording.delete(cam.id);
      finish(cam.id, rec);
    }, 500);
  } catch (e) { console.error(`Alert clip for ${alert.id} not recorded: ${e.message}`); }
}

// Why a cut has no video, by what is known: nothing was recorded at all (with the stream's state), or the recording
// has video but not of these seconds (and whether they lie before it, after it, or in a stall).
function noVideo(camId, rec, from, to) {
  const clock = t => new Date(t).toLocaleTimeString(), first = rec.frames[0]?.t, last = rec.frames.at(-1)?.t;
  if (rec.frames.length < 2) {
    const s = cameraStatus(camId);
    return `No video was recorded: the camera's ${rec.stream} stream sent no pictures (stream ${s.status}${s.error ? ': ' + s.error : ''}${s.lastFrameAt ? ', last picture at ' + clock(s.lastFrameAt) : ''}).`;
  }
  return `No video of ${clock(from)} to ${clock(to)}: the recording has ${rec.frames.length} pictures from ${clock(first)} to ${clock(last)}, ${to < first ? 'the earlier video was no longer in memory' : from > last ? 'the stream sent no more after that' : 'the stream stalled in between'}.`;
}

// The recording's frames from `from` to `to` -> a saved MP4 with its marks: { file, seconds, marks }, and note: what
// the alert's log should say when the camera did not send all of it ('' when it did).
async function saveCut(camId, rec, from, to, name) {
  const part = rec.frames.filter(f => f.t >= from && f.t <= to);
  if (part.length < 2) throw new Error(noVideo(camId, rec, from, to));
  const fps = PROFILES[rec.stream].fps, t0 = part[0].t, t1 = part.at(-1).t;
  const file = await encode(evenFrames(part, fps), path.join(VIDEOS_DIR, camId, name), fps);
  const marks = marksBetween(camId, t0, t1).slice(-MAX_MARKS).map(m => ({ s: Math.round((m.t - t0) / 10) / 100, objects: m.objects }));
  const seconds = Math.round((t1 - t0) / 1000), want = Math.round((to - from) / 1000), gap = part.reduce((g, f, i) => i ? Math.max(g, f.t - part[i - 1].t) : 0, 0);
  const note = seconds < want - 2 ? ` of ${want} s: the camera's stream sent no more video` : gap > 3000 ? `, frozen for ${Math.round(gap / 1000)} s where the camera's stream stalled` : '';
  return { file: path.relative(VIDEOS_DIR, file).split(path.sep).join('/'), seconds, marks, note };
}

// Save an alert's own clip (alerts whose clips start within a second of each other share one file). Resolves to
// whether it was saved.
function saveShort(camId, rec, a) {
  const from = shortFrom(rec, a);
  let cut = rec.cuts.find(x => Math.abs(x.from - from) < 1000);
  if (!cut) rec.cuts.push(cut = { from, clip: saveCut(camId, rec, from, from + rec.plan.len, `${a.time}.mp4`) });
  // from > a.time: the video of the alert's moment was no longer in memory (a late alert, or one that joined a
  // recording begun after it).
  return cut.clip.then(({ note, ...clip }) => { update(a, { status: 'saved', error: '', ...clip }, `Video clip saved (${clip.seconds} s${note})${from > a.time ? '. It starts after the moment of the alert: the earlier video was no longer in memory' : ''}`); return true; }, e => {
    console.error(`Alert clip for camera ${camId} failed: ${e.message}`);
    update(a, { status: 'failed', error: e.message }, `No video clip: ${e.message}`); return false;
  });
}

// The recording ended: every alert has its clip (saveShort); then the extended video, shared by its alerts.
async function finish(camId, rec) {
  const ok = await Promise.all(rec.alerts.map(a => rec.shorts.get(a))), saved = rec.alerts.filter((a, i) => ok[i]), lost = rec.alerts.filter((a, i) => !ok[i]);
  // An alert whose own seconds have no video (the stream stalled) gets what the recording does have, as its clip.
  if (lost.length) try {
    const { note, ...clip } = await saveCut(camId, rec, rec.from, rec.until, `${lost[0].time}.mp4`);
    for (const a of lost) update(a, { status: 'saved', error: '', ...clip }, `Video clip saved from the video the camera did send (${clip.seconds} s${note}): none came in the alert's own seconds`);
  } catch { /* nothing else was recorded: the clip stays failed, with saveShort's reason */ }
  const last = Math.min(rec.frames.at(-1)?.t ?? rec.from, rec.until);
  if (!rec.plan.ext || !saved.length) return;
  if (last - rec.from < rec.plan.len + 2000) { for (const a of saved) update(a, {}, 'No extended video: the camera sent no more video than the alert clip'); return; }
  try {
    const { note, ...extended } = await saveCut(camId, rec, rec.from, rec.until, `${rec.alerts[0].time}-full.mp4`);
    for (const a of saved) update(a, { extended }, `Extended video saved (${extended.seconds} s${note})`);
  } catch (e) {
    console.error(`Extended video for camera ${camId} failed: ${e.message}`);
    for (const a of saved) update(a, {}, `No extended video: ${e.message}`);
  }
}

// The frames on an even timeline of fps pictures a second: for each moment the frame that had arrived by then (the
// one before is repeated over a gap; of a burst only the last is kept). A second of the clip is then a second of
// what happened, so motion does not speed up and slow down, and the marks (timed the same way) stay on their objects.
export function evenFrames(frames, fps) {
  const step = 1000 / fps, t0 = frames[0].t, n = Math.round((frames.at(-1).t - t0) / step) + 1, out = [];
  for (let i = 0, k = 0; i < n; i++) {
    while (k + 1 < frames.length && frames[k + 1].t <= t0 + (i + 0.5) * step) k++;
    out.push(frames[k].jpeg);
  }
  return out;
}

// JPEGs (one per 1/fps seconds) -> H.264 MP4. A keyframe every 2 s, so seeking in the player is instant. Returns
// the file written.
function encode(jpegs, file, fps) {
  const tmp = tempPath(file);
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(fps), '-i', 'pipe:0',
      '-an', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(CRF), '-g', String(fps * 2),
      '-movflags', '+faststart', '-f', 'mp4', '-y', tmp], { windowsHide: true });
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), ENCODE_TIMEOUT_MS);
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.stdin.on('error', () => { /* ffmpeg stopped early: its exit code reports it */ });
    p.on('error', e => { clearTimeout(timer); fs.rmSync(tmp, { force: true }); reject(e); });
    p.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 1000) { fs.rmSync(tmp, { force: true }); return reject(new Error(`encoding failed (${err.trim().split(/\r?\n/).pop() || 'ffmpeg exit ' + code})`)); }
      try { resolve(commitTemp(tmp, file, { unique: true })); } catch (e) { reject(e); }
    });
    for (const jpeg of jpegs) p.stdin.write(jpeg);
    p.stdin.end();
  });
}

// Days a site's alert clips are kept, counted from the alert's time: the server's lock (config.js), else the site's setting.
export const clipDays = siteId => CLIP_DAYS_LOCK || siteSettings(siteId).clips.retentionDays;
// The files of an alert's clip (relative to the videos folder): the alert clip and its extended video.
export const clipFiles = clip => [clip?.file, clip?.extended?.file].filter(Boolean);
// Hourly: clips older than their site's clipDays() go (the alert keeps status 'deleted'); files no alert
// points to and leftover temporary files go after an hour.
export function cleanupClips() {
  const refs = new Set(), now = Date.now();
  let changed = false;
  for (const a of db.alerts) {
    if (a.clip?.status !== 'saved') continue;
    const keepDays = clipDays(a.siteId);
    if (a.time < now - keepDays * 864e5) { for (const f of clipFiles(a.clip)) fs.rmSync(path.join(VIDEOS_DIR, f), { force: true }); a.clip = { status: 'deleted', error: `Deleted after ${keepDays} days` }; changed = true; }
    else for (const f of clipFiles(a.clip)) refs.add(f);
  }
  if (changed) saveDb();
  let dirs; try { dirs = fs.readdirSync(VIDEOS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return; }
  for (const d of dirs) {
    let files; try { files = fs.readdirSync(path.join(VIDEOS_DIR, d.name)); } catch { continue; } // removed meanwhile
    for (const f of files) {
      const full = path.join(VIDEOS_DIR, d.name, f);
      try { if (!refs.has(`${d.name}/${f}`) && Date.now() - fs.statSync(full).mtimeMs > 3600e3) fs.rmSync(full, { force: true }); } catch { /* gone */ }
    }
  }
}

export function startClips() {
  // A clip still 'recording' was cut off by a restart: its frames were only in memory.
  let cut = false;
  for (const a of db.alerts) if (a.clip?.status === 'recording') { a.clip = { status: 'failed', error: 'The app restarted while recording.' }; cut = true; }
  if (cut) saveDb();
  reconcileBuffers();
  setInterval(reconcileBuffers, 5000).unref();
  setInterval(cleanupClips, 3600e3).unref();
  setTimeout(cleanupClips, 120e3).unref();
}
