// Alert video clips, by the clip settings of the camera's site (db.js siteSettings: settings.clips below). Every
// camera that can raise an alert (AI on, or watched by face recognition) keeps a pre-roll
// buffer: the last settings.clips.preSeconds of its live stream (the shared 'main' or 'sub' pipeline of stream.js, so
// any source type works), plus LATENCY_MS because an alert is raised only after the AI looked at its frame. When an
// alert is raised (makeAlert, for every kind of alert) the clip takes the buffered video from preSeconds before the
// alert's frame, records settings.clips.seconds more, and ffmpeg encodes it to H.264 MP4, which plays in every
// browser. Frames reach the server unevenly (a busy DVR or PC sends them in bursts, or fewer than the stream's rate),
// so the clip is laid on an even timeline first (evenFrames): it plays at the speed things happened. File: <storage>/videos/<camId>/<t>.mp4, written through storage.js (temporary file, then renamed; never over a
// file). Another alert on the same camera while it records joins that clip and extends it (up to MAX_TOTAL_MS).
// alert.clip = { status: recording | saved | failed | deleted, file (relative to the videos folder), seconds, error,
// marks: [{ s, objects }] }: the camera's marks while it recorded (track.js: the AI's marks, tracked ones such as
// cash where they were at that moment), s = seconds into the clip; the alert page draws them as the clip plays.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { db, saveDb, siteSettings } from './db.js';
import { VIDEOS_DIR, CLIP_DAYS_LOCK } from './config.js';
import { follow, PROFILES } from './stream.js';
import { tempPath, commitTemp } from './storage.js';
import { broadcast } from './events.js';
import { marksBetween } from './track.js';
import { faceCameraIds } from './faces.js';

const MAX_MARKS = 600;               // mark snapshots stored with one clip (5 a second for two minutes)

const MAX_RECORDING = 4;             // cameras recording at the same time (CPU and memory guard)
const MAX_TOTAL_MS = 60000;          // a clip extended by further alerts stops recording this long after it began
const MAX_BYTES = 400e6;             // frames kept in memory for one clip
const LATENCY_MS = 60000;            // an alert can be raised this long after its frame (AI call, second look)
const MAX_BUFFER_BYTES = 150e6;      // pre-roll kept in memory per camera
const CRF = 20;                      // H.264 quality (lower = sharper and bigger; clips are kept on local storage)
const ENCODE_TIMEOUT_MS = 120000;
const recording = new Map();         // camId -> { start, until, alerts, frames, bytes }
const buffers = new Map();           // camId -> { stream, stop, frames: [{ t, jpeg }], bytes }

const clipsOf = cam => siteSettings(cam.siteId).clips;
const clipStream = cam => clipsOf(cam).stream === 'main' ? 'main' : 'sub';
// Keep a pre-roll buffer for every camera that can raise an alert; stop the others. Runs every 5 s.
function reconcileBuffers() {
  const faces = new Set(faceCameraIds()), want = new Map(); // camId -> the stream its site's clips use
  for (const x of db.cameras) {
    const c = clipsOf(x);
    if (c.enabled && c.preSeconds > 0 && x.enabled !== false && (x.ai?.enabled || faces.has(x.id))) want.set(x.id, clipStream(x));
  }
  for (const [id, b] of buffers) if (want.get(id) !== b.stream) { b.stop(); buffers.delete(id); }
  for (const [id, stream] of want) if (!buffers.has(id)) {
    const b = { stream, frames: [], bytes: 0 };
    b.stop = follow(id, stream, 0, jpeg => {
      const cam = db.cameras.find(x => x.id === id), now = Date.now(), keepFrom = now - (cam ? clipsOf(cam).preSeconds : 0) * 1000 - LATENCY_MS;
      b.frames.push({ t: now, jpeg }); b.bytes += jpeg.length;
      while (b.frames.length && (b.frames[0].t < keepFrom || b.bytes > MAX_BUFFER_BYTES)) b.bytes -= b.frames.shift().jpeg.length;
    });
    buffers.set(id, b);
  }
}

const update = (alert, clip, msg) => {
  alert.clip = { ...alert.clip, ...clip };
  if (msg) alert.log.push({ t: Date.now(), msg });
  saveDb(); broadcast('alert-update', alert);
};

// Start (or join) the clip for a new alert. Never throws: a clip is never worth losing the alert.
export function recordClip(alert) {
  try {
    const cam = db.cameras.find(x => x.id === alert.camId), c = cam && clipsOf(cam);
    if (!cam || !c.enabled || cam.enabled === false) return;
    const ms = c.seconds * 1000, cur = recording.get(cam.id);
    if (cur) {
      cur.alerts.push(alert);
      cur.until = Math.min(cur.start + Math.max(MAX_TOTAL_MS, ms), Math.max(cur.until, Date.now() + ms));
      return update(alert, { status: 'recording' }, 'Recording video clip (joined the clip already recording)');
    }
    if (recording.size >= MAX_RECORDING) return update(alert, { status: 'failed', error: 'Too many clips were recording at once.' }, 'No video clip: too many clips recording at once');
    const rec = { start: Date.now(), until: Date.now() + ms, alerts: [alert], frames: [], bytes: 0, stream: clipStream(cam) };
    // Pre-roll: what the buffer holds from preSeconds before the alert's frame (its pipeline is the one followed below,
    // so the live frames continue where the buffer ends).
    const from = alert.time - c.preSeconds * 1000;
    for (const f of buffers.get(cam.id)?.frames || []) if (f.t >= from) { rec.frames.push(f); rec.bytes += f.jpeg.length; }
    recording.set(cam.id, rec);
    update(alert, { status: 'recording' }, `Recording a video clip (${rec.frames.length ? `from ${Math.round((Date.now() - rec.frames[0].t) / 1000)} s before, ` : ''}${c.seconds} s after)`);
    const stop = follow(cam.id, rec.stream, 0, jpeg => {
      if (Date.now() > rec.until || rec.bytes + jpeg.length > MAX_BYTES) return;
      rec.frames.push({ t: Date.now(), jpeg }); rec.bytes += jpeg.length;
    });
    const timer = setInterval(() => {
      if (Date.now() <= rec.until && rec.bytes < MAX_BYTES) return;
      clearInterval(timer); stop(); recording.delete(cam.id);
      finish(cam.id, rec);
    }, 500);
  } catch (e) { console.error(`Alert clip for ${alert.id} not recorded: ${e.message}`); }
}

async function finish(camId, rec) {
  const { frames, alerts } = rec;
  let clip;
  try {
    if (frames.length < 2) throw new Error('No video came from the camera while recording.');
    const secs = (frames.at(-1).t - frames[0].t) / 1000, fps = PROFILES[rec.stream].fps;
    const file = await encode(evenFrames(frames, fps), path.join(VIDEOS_DIR, camId, `${alerts[0].time}.mp4`), fps);
    const t0 = frames[0].t, marks = marksBetween(camId, t0, frames.at(-1).t).slice(-MAX_MARKS).map(m => ({ s: Math.round((m.t - t0) / 10) / 100, objects: m.objects }));
    clip = { status: 'saved', file: path.relative(VIDEOS_DIR, file).split(path.sep).join('/'), seconds: Math.round(secs), error: '', marks };
  } catch (e) {
    clip = { status: 'failed', error: e.message };
    console.error(`Alert clip for camera ${camId} failed: ${e.message}`);
  }
  for (const a of alerts) update(a, clip, clip.status === 'saved' ? `Video clip saved (${clip.seconds} s)` : `No video clip: ${clip.error}`);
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
// Hourly: clips older than their site's clipDays() go (the alert keeps status 'deleted'); files no alert
// points to and leftover temporary files go after an hour.
export function cleanupClips() {
  const refs = new Set(), now = Date.now();
  let changed = false;
  for (const a of db.alerts) {
    if (a.clip?.status !== 'saved') continue;
    const keepDays = clipDays(a.siteId);
    if (a.time < now - keepDays * 864e5) { fs.rmSync(path.join(VIDEOS_DIR, a.clip.file), { force: true }); a.clip = { status: 'deleted', error: `Deleted after ${keepDays} days` }; changed = true; }
    else refs.add(a.clip.file);
  }
  if (changed) saveDb();
  let dirs; try { dirs = fs.readdirSync(VIDEOS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return; }
  for (const d of dirs) for (const f of fs.readdirSync(path.join(VIDEOS_DIR, d.name))) {
    const full = path.join(VIDEOS_DIR, d.name, f);
    try { if (!refs.has(`${d.name}/${f}`) && Date.now() - fs.statSync(full).mtimeMs > 3600e3) fs.rmSync(full, { force: true }); } catch { /* gone */ }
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
