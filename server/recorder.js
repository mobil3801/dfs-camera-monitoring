// Recording on this PC, for cameras whose DVR/NVR recording cannot be played back here (a cloud (UID) recorder seen
// through its maker's viewer window, plain RTSP/MJPEG/window cameras). Each such camera's live video (the shared
// 'main' pipeline of stream.js, the same picture as Live View) goes to one ffmpeg process that encodes H.264 and
// writes one MPEG-TS file per SEGMENT_S: <storage>/recordings/<camId>/<YYYYMMDD-HHMMSS>.ts, named by the local time
// it starts. TS segments stay playable when the app or the PC stops suddenly. Playback's Recorder mode reads them
// back (playbackSource, used by stream.js sourceFor). The recording settings are each site's own (db.js
// siteSettings): a camera is recorded when its site has recording on, its files go hourly after its site's
// retentionDays, and the oldest first whenever the disk has less free than their site's minFreeGB. With RECORDING=off (config.js, a rented
// server) nothing is recorded; files brought from a PC still play and age out.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { db, siteSettings } from './db.js';
import { RECORDINGS_DIR, RECORDING_ALLOWED } from './config.js'; // RECORDINGS_DIR is a live binding: follows a storage move
import { BRANDS } from './brands.js';
import { follow } from './stream.js';

const SEGMENT_S = 60;
const FPS = 15;
const CRF = 23;
const NAME = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.ts$/;
const GAP_MS = 5000;                 // segments closer than this count as one recorded range
const writers = new Map();           // camId -> { stop }

// Cameras recorded here: enabled, not a test pattern, without playback from their own DVR/NVR, and not switched off
// per camera (`recordHere: false`, for a recorder that keeps its own copy but has no playback template here).
export function dvrPlayback(cam) {
  const rec = cam.sourceType === 'recorder' && db.recorders.find(r => r.id === cam.recorderId);
  return !!(rec && BRANDS[rec.brand]?.playback);
}
const recordedHere = cam => cam.enabled !== false && cam.recordHere !== false && cam.sourceType !== 'demo' && !dvrPlayback(cam);
const camDir = id => path.join(RECORDINGS_DIR, id);
// A camera's whole recording on this PC (its site was deleted: purge.js).
export const removeRecordings = camId => fs.rmSync(camDir(camId), { recursive: true, force: true });

// ---------- writing ----------
function startWriter(cam) {
  const w = { stopped: false, retry: 0 };
  const run = () => {
    if (w.stopped) return;
    fs.mkdirSync(camDir(cam.id), { recursive: true });
    const p = w.proc = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-use_wallclock_as_timestamps', '1', '-c:v', 'mjpeg', '-i', 'pipe:0', '-an',
      '-vf', `fps=${FPS},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(CRF), '-g', String(FPS * 2),
      '-f', 'segment', '-segment_time', String(SEGMENT_S), '-segment_format', 'mpegts', '-reset_timestamps', '1', '-strftime', '1',
      path.join(camDir(cam.id), '%Y%m%d-%H%M%S.ts')], { windowsHide: true });
    let err = '';
    p.stdin.on('error', () => { /* ffmpeg stopped: 'close' restarts it */ });
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.on('close', code => {
      if (w.proc === p) w.proc = null;
      if (w.stopped) return;
      if (code) console.warn(`[recorder] ${cam.name}: ${err.trim().split(/\r?\n/).pop() || 'ffmpeg exit ' + code}`);
      setTimeout(run, Math.min(30000, 2000 * 2 ** w.retry++));
    });
  };
  run();
  // A frame is dropped while ffmpeg is still busy with two (same rule as stream.js window sources).
  const unfollow = follow(cam.id, 'main', 0, jpeg => { const p = w.proc; if (p && p.stdin.writableLength < 2 * jpeg.length) { p.stdin.write(jpeg); w.retry = 0; } });
  w.stop = () => { w.stopped = true; unfollow(); w.proc?.stdin.end(); }; // closing stdin lets ffmpeg finish the segment
  return w;
}

export function reconcileRecording() {
  const want = new Set(RECORDING_ALLOWED ? db.cameras.filter(c => recordedHere(c) && siteSettings(c.siteId).recording.enabled).map(c => c.id) : []);
  for (const [id, w] of writers) if (!want.has(id)) { w.stop(); writers.delete(id); }
  for (const id of want) if (!writers.has(id)) writers.set(id, startWriter(db.cameras.find(c => c.id === id)));
}

// ---------- reading ----------
// One camera's segments, oldest first: { file, start, end } (end: the file's last write).
export function segments(camId) {
  let names; try { names = fs.readdirSync(camDir(camId)); } catch { return []; }
  const out = [];
  for (const n of names) {
    const m = NAME.exec(n); if (!m) continue;
    const file = path.join(camDir(camId), n), start = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    try { out.push({ file, start, end: Math.max(start + 1000, fs.statSync(file).mtimeMs) }); } catch { /* deleted meanwhile */ }
  }
  return out.sort((a, b) => a.start - b.start);
}
// Recorded time ranges [[start, end], ...] between from and to, for the Playback timeline.
export function recordedRanges(camId, from, to) {
  const out = [];
  for (const s of segments(camId)) {
    if (s.end < from || s.start > to) continue;
    const last = out.at(-1);
    if (last && s.start - last[1] < GAP_MS) last[1] = Math.max(last[1], s.end); else out.push([s.start, s.end]);
  }
  return out;
}
// The stream.js source for playing this camera's recording from startMs (or the next recorded moment after it):
// an ffconcat list of the segments from there on, the first one entered at the right second. null: nothing recorded.
export function playbackSource(camId, startMs) {
  const segs = segments(camId).filter(s => s.end > startMs);
  if (!segs.length) return null;
  const lines = ['ffconcat version 1.0'];
  segs.forEach((s, i) => {
    lines.push(`file '${s.file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
    if (i === 0 && startMs > s.start) lines.push(`inpoint ${((startMs - s.start) / 1000).toFixed(2)}`);
  });
  const list = path.join(os.tmpdir(), `dfs-pb-${camId}-${Math.floor(startMs / 1000)}.ffconcat`);
  fs.writeFileSync(list, lines.join('\n'));
  return { type: 'recording', url: list, from: Math.max(startMs, segs[0].start) };
}

// ---------- retention ----------
export function cleanupRecordings() {
  // A folder's settings are those of its camera's site (a deleted camera's leftovers: the defaults).
  const cfg = new Map(), of = s => cfg.get(s.cam), now = Date.now();
  let dirs; try { dirs = fs.readdirSync(RECORDINGS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); } catch { return; }
  for (const id of dirs) cfg.set(id, siteSettings(db.cameras.find(c => c.id === id)?.siteId).recording);
  const all = dirs.flatMap(id => segments(id).map(s => ({ ...s, cam: id }))).sort((a, b) => a.start - b.start);
  const old = s => s.end < now - of(s).retentionDays * 864e5;
  for (const s of all.filter(old)) fs.rmSync(s.file, { force: true });
  // Low disk: the oldest segments go until minFreeGB is free (never the last 10 minutes).
  const free = () => { try { const st = fs.statfsSync(RECORDINGS_DIR); return st.bavail * st.bsize; } catch { return Infinity; } };
  for (const s of all.filter(s => !old(s) && s.end < now - 600e3)) {
    if (free() < of(s).minFreeGB * 1e9) fs.rmSync(s.file, { force: true });
  }
}

export function startRecording() {
  reconcileRecording();
  setInterval(reconcileRecording, 5000).unref();
  setInterval(cleanupRecordings, 3600e3).unref();
  setTimeout(cleanupRecordings, 60e3).unref();
}
