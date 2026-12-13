// Alert video clips. When an alert is raised (makeAlert, for every kind of alert), the camera's
// live stream (the shared 'sub' or 'main' pipeline of stream.js, so any source type works) is recorded for
// settings.clips.seconds and encoded by ffmpeg to H.264 MP4, which plays in every browser:
// <storage>/videos/<camId>/<t>.mp4, written through storage.js (temporary file, then renamed; never over a file).
// Another alert on the same camera while it records joins that clip and extends it (up to MAX_TOTAL_MS).
// alert.clip = { status: recording | saved | failed | deleted, file (relative to the videos folder), seconds, error,
// marks: [{ s, objects }] }: the camera's marks while it recorded (track.js: the AI's marks, tracked ones such as
// cash where they were at that moment), s = seconds into the clip; the alert page draws them as the clip plays.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { db, saveDb } from './db.js';
import { VIDEOS_DIR } from './config.js';
import { follow } from './stream.js';
import { tempPath, commitTemp } from './storage.js';
import { broadcast } from './events.js';
import { marksBetween } from './track.js';

const MAX_MARKS = 600;               // mark snapshots stored with one clip (5 a second for two minutes)

const MAX_RECORDING = 4;             // cameras recording at the same time (CPU and memory guard)
const MAX_TOTAL_MS = 60000;          // a clip extended by further alerts stops at this length
const MAX_BYTES = 200e6;             // frames kept in memory for one clip
const ENCODE_TIMEOUT_MS = 120000;
const recording = new Map();         // camId -> { start, until, alerts, frames, bytes }

const update = (alert, clip, msg) => {
  alert.clip = { ...alert.clip, ...clip };
  if (msg) alert.log.push({ t: Date.now(), msg });
  saveDb(); broadcast('alert-update', alert);
};

// Start (or join) the clip for a new alert. Never throws: a clip is never worth losing the alert.
export function recordClip(alert) {
  try {
    const c = db.settings.clips, cam = db.cameras.find(x => x.id === alert.camId);
    if (!c.enabled || !cam || cam.enabled === false) return;
    const ms = c.seconds * 1000, cur = recording.get(cam.id);
    if (cur) {
      cur.alerts.push(alert);
      cur.until = Math.min(cur.start + Math.max(MAX_TOTAL_MS, ms), Math.max(cur.until, Date.now() + ms));
      return update(alert, { status: 'recording' }, 'Recording video clip (joined the clip already recording)');
    }
    if (recording.size >= MAX_RECORDING) return update(alert, { status: 'failed', error: 'Too many clips were recording at once.' }, 'No video clip: too many clips recording at once');
    const rec = { start: Date.now(), until: Date.now() + ms, alerts: [alert], frames: [], bytes: 0 };
    recording.set(cam.id, rec);
    update(alert, { status: 'recording' }, `Recording a ${c.seconds} s video clip`);
    const stop = follow(cam.id, c.stream === 'main' ? 'main' : 'sub', 0, jpeg => {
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
    const secs = (frames.at(-1).t - frames[0].t) / 1000;
    const file = await encode(frames, path.join(VIDEOS_DIR, camId, `${alerts[0].time}.mp4`), Math.min(30, Math.max(0.5, (frames.length - 1) / (secs || 1))));
    const t0 = frames[0].t, marks = marksBetween(camId, t0, frames.at(-1).t).slice(-MAX_MARKS).map(m => ({ s: Math.round((m.t - t0) / 10) / 100, objects: m.objects }));
    clip = { status: 'saved', file: path.relative(VIDEOS_DIR, file).split(path.sep).join('/'), seconds: Math.round(secs), error: '', marks };
  } catch (e) {
    clip = { status: 'failed', error: e.message };
    console.error(`Alert clip for camera ${camId} failed: ${e.message}`);
  }
  for (const a of alerts) update(a, clip, clip.status === 'saved' ? `Video clip saved (${clip.seconds} s)` : `No video clip: ${clip.error}`);
}

// JPEG frames -> H.264 MP4 at the rate they arrived. Returns the file written.
function encode(frames, file, fps) {
  const tmp = tempPath(file);
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', fps.toFixed(3), '-i', 'pipe:0',
      '-an', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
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
    for (const f of frames) p.stdin.write(f.jpeg);
    p.stdin.end();
  });
}

// Hourly: clips older than settings.clips.retentionDays go (the alert keeps status 'deleted'); files no alert
// points to and leftover temporary files go after an hour.
export function cleanupClips() {
  const keepDays = db.settings.clips.retentionDays, cutoff = Date.now() - keepDays * 864e5, refs = new Set();
  let changed = false;
  for (const a of db.alerts) {
    if (a.clip?.status !== 'saved') continue;
    if (a.time < cutoff) { fs.rmSync(path.join(VIDEOS_DIR, a.clip.file), { force: true }); a.clip = { status: 'deleted', error: `Deleted after ${keepDays} days` }; changed = true; }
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
  setInterval(cleanupClips, 3600e3).unref();
  setTimeout(cleanupClips, 120e3).unref();
}
