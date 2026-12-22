// Alert video clips, by the clip settings of the camera's site (db.js siteSettings: settings.clips, clipPlan below).
// Every camera that can raise an alert (in an enabled alert rule, or watched by face recognition) keeps a pre-roll buffer: the last
// seconds of its stream that a recording reaches back before the alert (clipPlan back), plus LATENCY_MS because an
// alert is raised only after the AI looked at its frame. What the buffer holds (openBuffer):
// - an RTSP camera: its own compressed video (H.264/H.265 as MPEG-TS), as it came from the camera. Nothing is
//   decoded while no alert is raised, and a camera whose AI reads the clips' stream sends it over the AI's own
//   connection (stream.js videoProfile): one connection and one ffmpeg per camera for the AI and its clips. A cut
//   starts at a keyframe (tsCut) and is decoded only then, when the clip is made;
// - any other source (MJPEG, a file, the test pattern, a stream whose video ffmpeg cannot pass
//   on): the JPEG frames of the shared 'main' or 'sub' pipeline of stream.js.
// When an alert is raised (makeAlert, for every kind of alert) two videos are cut from one recording:
// - the alert clip: clipSeconds (15-30) of the incident, from where it began (clipBefore: the analyzer's estimate,
//   alert.began, at least preSeconds and at most clipSeconds - CLIP_AFTER_SEC before the alert's frame); saved as
//   soon as its seconds are recorded, so the alert gets its video quickly;
// - the extended video (settings.clips.extended): extendedSeconds (45-60) around the alert clip, the same time
//   added before and after it; the alert page's Extended video button plays it.
// ffmpeg encodes each to H.264 MP4, which plays in every browser. Compressed video carries its own timing; JPEG
// frames reach the server unevenly (a busy DVR sends them in bursts, or fewer than the stream's rate), so
// they are laid on an even timeline first (evenFrames): either way a video plays at the speed things happened. Files: <storage>/videos/<camId>/<t>.mp4 and <t>-full.mp4, written through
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
import { db, saveDb, siteSettings, aiWatched } from './db.js';
import { siteDir, storedPath, CLIP_DAYS_LOCK, CLIP_AFTER_SEC, ALERT_DAYS } from './config.js';
import { follow, PROFILES, cameraStatus, clipStreamOf, videoProfile, lookCopy, TS_INPUT, fitScale } from './stream.js';
import { tempPath, commitTempAsync, removeStored } from './storage.js';
import { broadcast } from './events.js';
import { heldAlerts, alertOut } from './alerts.js';
import { marksBetween } from './track.js';
import { faceCameraIds } from './faces.js';
import { sendClip } from './telegram.js';
import { fmtT } from '../public/js/time.js';

const MAX_MARKS = 900;               // mark snapshots stored with one clip (the tracker's 5 a second and the cash watch's 3, for the longest extended video: 90 s)

const MAX_RECORDING = 4;             // cameras recording at the same time (CPU and memory guard)
const MAX_TOTAL_MS = 60000;          // a recording stretched by further alerts runs at least this long from its first frame
const MAX_BYTES = 400e6;             // video kept in memory for one clip
const LATENCY_MS = 120000;           // an alert can be raised this long after its frame (the AI call, up to 90 s, and the frame of a look can be 30 s old: analyzer.js PEAK_MAX_MS)
const MAX_BUFFER_BYTES = 450e6;      // pre-roll kept in memory per camera (compressed video: about 0.1-0.6 MB a second; a main stream as JPEG frames: ~3.6 MB a second, which is kept at fewer pictures a second when it does not fit: openBuffer)
const MAX_BUFFERS_BYTES = 2e9;       // ... and for all cameras together: each buffer gets an equal share of it
const CRF = 20;                      // H.264 quality (lower = sharper and bigger; clips are kept on local storage)
const TS_FPS = 15;                   // pictures a second of a clip cut from compressed video: an even rate every player handles, whatever the camera sends (a recorder's main stream can be one picture every few seconds)
const ENCODE_TIMEOUT_MS = 120000;
const recording = new Map();         // camId -> { from, until, plan, stream, ts, alerts, frames, bytes, cuts, shorts }
const buffers = new Map();           // camId -> the camera's pre-roll (openBuffer)
const lookBuffers = new Map();       // camId -> the AI's own stream's compressed video, for its looks' videos (openLookBuffer)
const LOOK_KEEP_MS = 30000;          // ... of the last half minute (a look's video reaches 15 s back and is cut seconds after its frame)
const LOOK_BYTES = 60e6;             // ... and this much at most per camera (a main stream: 0.2-0.8 MB a second)

const clipsOf = cam => siteSettings(cam.siteId).clips;
// A site's clip settings as times in ms. pre: the alert clip starts at least this long before the alert's frame;
// most: at most this long before it (the clip runs config.js CLIP_AFTER_SEC past the frame); len: its length; ext:
// the extended video's length (0 = none); pad: the time the extended video adds before and after the alert clip;
// back: how far before the alert's frame a recording reaches (an alert clip that starts as early as it can, with its
// pad).
export function clipPlan(c) {
  const len = c.clipSeconds * 1000, most = Math.max(0, len - CLIP_AFTER_SEC * 1000), pre = Math.min(c.preSeconds * 1000, most);
  const ext = c.extended ? Math.max(c.extendedSeconds * 1000, len) : 0, pad = ext ? (ext - len) / 2 : 0;
  return { pre, most, len, ext, pad, back: most + pad };
}
// How long before an alert's frame its clip starts: the incident in it. The AI's frame is often the end of what
// happened, not its beginning (seen on MOBIL, 2026-12-18: a man browsed a candy display for 15 s, the frame the
// alert was raised on showed him walking off, and a clip that began 2 s before that frame showed an empty store). So
// the clip begins a moment (INCIDENT_LEAD_MS) before the incident began (alert.began: the analyzer's estimate, the
// people in view, else the motion), at least `pre` and at most `most` before the frame; an alert with no estimate
// (a watchlist face) starts `pre` before it.
const INCIDENT_LEAD_MS = 2000;
export const clipBefore = (a, plan) => !(a.began > 0) || a.began >= a.time ? plan.pre
  : Math.min(plan.most, Math.max(plan.pre, a.time - a.began + INCIDENT_LEAD_MS));
// ---------- compressed video (MPEG-TS) ----------
// MPEG-TS is a row of 188-byte packets. A packet that starts a keyframe carries the "random access" mark, and two
// small tables (PAT, PMT) say what the stream holds: a player needs them before the first picture.
const TS = 188;
// data: whole packets. Returns the offset of the first packet that starts a keyframe, or -1, and notes the tables
// of this run of the stream in tb.
function scanTs(data, tb) {
  let key = -1;
  for (let p = 0; p + TS <= data.length; p += TS) {
    if (data[p] !== 0x47) continue;
    const pid = (data[p + 1] & 0x1f) << 8 | data[p + 2];
    if (pid === 0) { if (!tb.pat) { tb.pat = Buffer.from(data.subarray(p, p + TS)); tb.pmtPid = (data[p + 15] & 0x1f) << 8 | data[p + 16]; } }
    else if (pid === tb.pmtPid) { if (!tb.pmt) tb.pmt = Buffer.from(data.subarray(p, p + TS)); }
    else if (key < 0 && (data[p + 3] & 0x20) && data[p + 4] > 0 && (data[p + 5] & 0x40)) key = p;
  }
  return key;
}
// Where the first whole packet starts in a piece taken from the middle of a stream (three packet starts in a row,
// 188 bytes apart), or -1 when it is too short to tell.
function tsSync(data) {
  for (let o = 0; o < TS && o + 2 * TS < data.length; o++) if (data[o] === 0x47 && data[o + TS] === 0x47 && data[o + 2 * TS] === 0x47) return o;
  return -1;
}
// What a pipeline sends (stream.js video(): pieces of any length; first: ffmpeg started anew) -> items of whole
// packets: { t, data, key: scanTs, first (a run of the stream begins: ffmpeg started anew, or this reader joined a
// stream that was already running), tb }. now: the clock (a test gives its own).
export function tsItems(add, now = Date.now) {
  let carry = null, tb = null, begun = false, synced = false;
  return (chunk, first) => {
    if (first || !tb) { carry = null; tb = { pat: null, pmt: null, pmtPid: -1 }; begun = true; synced = !!first; }
    let data = carry ? Buffer.concat([carry, chunk]) : chunk;
    if (!synced) { // joined mid-stream: a piece need not start where a packet does
      const o = tsSync(data);
      if (o < 0) { carry = data.length < 8 * TS ? data : null; return; }
      data = data.subarray(o); synced = true;
    }
    const n = data.length - data.length % TS;
    carry = n < data.length ? data.subarray(n) : null;
    if (!n) return;
    data = data.subarray(0, n);
    add({ t: now(), data, key: scanTs(data, tb), first: begun, tb });
    begun = false;
  };
}
// The part of a recording's compressed video for the seconds from..to: { chunks (what ffmpeg is fed), ss (seconds
// of it to skip: it starts at the keyframe before `from`), t0, t1 (the real time the video covers), gap (its
// longest hole) }, or null when it has none. A recording can hold several runs (the stream was started anew in
// between: their timing does not connect); the run with the most of from..to is taken.
export function tsCut(items, from, to) {
  const runs = [];
  for (const it of items) { if (it.first || !runs.length) runs.push([]); runs.at(-1).push(it); }
  let best = null, most = 0;
  for (const run of runs) {
    const got = Math.min(to, run.at(-1).t) - Math.max(from, run[0].t);
    if (got > most) { most = got; best = run; }
  }
  if (!best) return null;
  const run = best.filter(it => it.t <= to + 300);
  let k = run.findLastIndex(it => it.key >= 0 && it.t <= from);
  if (k < 0) k = run.findIndex(it => it.key >= 0);
  const marked = k >= 0; // no keyframe mark at all (an unusual stream): ffmpeg finds the first picture it can show
  if (!marked) k = Math.max(0, run.findLastIndex(it => it.t <= from));
  const part = run.slice(k), t0 = Math.max(from, part[0].t), t1 = Math.min(to, part.at(-1).t);
  if (t1 - t0 < 1000) return null;
  const { pat, pmt } = part[0].tb;
  return {
    chunks: [...(pat && pmt ? [pat, pmt] : []), marked ? part[0].data.subarray(part[0].key) : part[0].data, ...part.slice(1).map(it => it.data)],
    ss: Math.max(0, from - part[0].t) / 1000, t0, t1, gap: part.reduce((g, it, i) => i ? Math.max(g, it.t - part[i - 1].t) : 0, 0)
  };
}

// ---------- pre-roll ----------
// What a camera's buffer reads: its clips' stream, and the pipeline that carries its compressed video ('' = none:
// JPEG frames). A buffer made for another source is made anew (reconcileBuffers).
const sourceOf = cam => `${clipStreamOf(cam)}|${videoProfile(cam) || ''}`;
// A camera's pre-roll: { source, stream, ts (compressed video, else JPEG frames), frames: [{ t, data, key }], bytes,
// taps (the recording that takes every new item), stop }. It reaches back as far as a clip can start before now:
// the site's clipPlan back plus LATENCY_MS, within its share of memory.
function openBuffer(cam) {
  const id = cam.id, stream = clipStreamOf(cam) || 'sub', via = videoProfile(cam);
  const b = { source: sourceOf(cam), stream, ts: !!via, frames: [], bytes: 0, thin: false, cut: false, taps: new Set() };
  const add = item => {
    for (const tap of b.taps) tap(item);
    const x = db.cameras.find(c => c.id === id), now = item.t, keep = (x ? clipPlan(clipsOf(x)).back : 0) + LATENCY_MS, keepFrom = now - keep;
    const cap = Math.min(MAX_BUFFER_BYTES, MAX_BUFFERS_BYTES / (buffers.size || 1));
    // JPEG frames of a big stream: the buffer must reach back to the alert's moment. When the stream is too big for
    // that, fewer pictures a second are kept, so that the whole time still fits: a clip's first seconds are then
    // less smooth (evenFrames repeats a picture), which beats a clip that starts after the incident.
    const gap = !b.ts && b.frames.length ? keep * 1.1 * (b.bytes / b.frames.length) / cap : 0;
    if (gap && now - b.frames.at(-1).t < gap) {
      if (!b.thin) { b.thin = true; console.warn(`[clips] ${x?.name || id}: the pre-roll of the ${stream} stream does not fit in memory at full rate; keeping a picture every ${Math.round(gap)} ms`); }
      return;
    }
    b.frames.push(item); b.bytes += item.data.length;
    while (b.frames.length && (b.frames[0].t < keepFrom || b.bytes > cap)) {
      if (b.frames[0].t >= keepFrom && !b.cut) { b.cut = true; console.warn(`[clips] ${x?.name || id}: the pre-roll is over its memory share; it reaches back ${Math.round((now - b.frames[0].t) / 1000)} s of ${Math.round(keep / 1000)} s`); }
      b.bytes -= b.frames.shift().data.length;
    }
  };
  b.stop = via ? follow(id, via, null, null, tsItems(add)) : follow(id, stream, jpeg => add({ t: Date.now(), data: jpeg, key: 0 }));
  return b;
}
// The AI's own stream's compressed video of a camera whose clips are cut from the other stream (stream.js lookCopy:
// the main stream for the AI, the sub-stream for clips): { stream, ts, frames, bytes, stop }, the last LOOK_KEEP_MS
// of it. The looks' videos are cut from it (heldStream and the others with look), so the AI gets the video of the
// stream it reads, as sharp as its picture; alert clips keep their own stream.
function openLookBuffer(cam) {
  const b = { stream: cam.ai?.stream || 'sub', ts: true, frames: [], bytes: 0 };
  const add = item => {
    b.frames.push(item); b.bytes += item.data.length;
    while (b.frames.length > 1 && (b.frames[0].t < item.t - LOOK_KEEP_MS || b.bytes > LOOK_BYTES)) b.bytes -= b.frames.shift().data.length;
  };
  b.stop = follow(cam.id, 'ai', null, null, tsItems(add));
  return b;
}
// The buffer a camera's video is read from. look: for a look's video, the AI's own stream's where the server holds
// some of it, else the clips' pre-roll.
const heldOf = (camId, look) => { const own = look ? lookBuffers.get(camId) : null; return own?.frames.length ? own : buffers.get(camId); };
// The camera's picture of the moment t, from the compressed video its pre-roll holds of that stream: a source for
// stream.js grabOnce ({ type: 'ts', chunks, ss }), which needs no connection to the camera for it; null when no
// such video is held (no pre-roll, one of JPEG frames or of another stream, or the video does not reach t).
// t: an AI frame's time; to: the end of the video wanted (a moment after t by default). The held video's items are
// timed when their packets arrive, the AI's frame when it comes out of the decoder: the same picture is HELD_LAG_MS
// earlier in the held video (measured 2026-12-18 on two LOTTO-FRONT alerts, whose AI frame matched their video best 1 s
// before the alert's moment), so both ends are moved back by that.
const HELD_LAG_MS = 1000;
export function heldVideo(camId, t, stream = 'main', to = t + 1500) {
  const b = [lookBuffers.get(camId), buffers.get(camId)].find(x => x?.ts && x.stream === stream && x.frames.length);
  const cut = b ? tsCut(b.frames, t - HELD_LAG_MS, to - HELD_LAG_MS) : null;
  return cut && { type: 'ts', chunks: cut.chunks, ss: cut.ss };
}
// Which stream's compressed video the server holds of a camera ('main' or 'sub'), or null when it holds none (clips
// off, a source that is no RTSP stream, or JPEG frames only): the stream to give heldVideo.
export const heldStream = (camId, look = false) => { const b = heldOf(camId, look); return b?.ts ? b.stream : null; };
// The moment, as an AI frame's time, up to which that video is held (0 when none is): a cut that takes in the moments
// after a frame just taken waits for it (the look's video). It runs HELD_LAG_MS ahead of the AI's frames.
export const heldUntil = (camId, look = false) => { const b = heldOf(camId, look); return b?.ts && b.frames.length ? b.frames.at(-1).t + HELD_LAG_MS : 0; };
// The moment, as an AI frame's time, from which that video can be cut (its first keyframe; 0 when none is held): a
// cut asked for from before it would begin later than asked.
export const heldFrom = (camId, look = false) => { const b = heldOf(camId, look), f = b?.ts ? b.frames.find(it => it.key >= 0) || b.frames[0] : null; return f ? f.t + HELD_LAG_MS : 0; };
// The camera's newest picture from that video (a source for stream.js grabOnce, as heldVideo), or null when none is
// held or it is older than maxAgeMs: a picture without a new connection to the camera (the zone editors, api.js).
const HELD_NOW_MS = 3000; // how much of the video's end is given: it starts at the keyframe before that
export function heldNow(camId, maxAgeMs = 60000) {
  const until = heldUntil(camId);
  return until && Date.now() - until < maxAgeMs ? heldVideo(camId, until - HELD_NOW_MS, heldStream(camId), until) : null;
}
// The marks of a recording's cut from t0 to t1 (its video's own times), each at its second in the cut. Compressed
// video is timed HELD_LAG_MS ahead of the AI's frames, whose times the marks carry: a mark goes on the picture it
// was made on, not a second after it (seen on MOBIL, GROCERY-03, 2026-12-18: the alert's box was drawn where the
// customer had walked on to). JPEG frames are timed as the AI's are (lag 0).
export const clipMarks = (camId, t0, t1, lag = 0) =>
  marksBetween(camId, t0 + lag, t1 + lag).slice(-MAX_MARKS).map(m => ({ s: Math.round((m.t - lag - t0) / 10) / 100, objects: m.objects }));
// Keep a pre-roll buffer for every camera that can raise an alert; stop the others (one that is recording is kept
// until its recording ends). Runs every 5 s.
function reconcileBuffers() {
  const faces = new Set(faceCameraIds()), want = new Map(); // camId -> sourceOf
  for (const x of db.cameras) if (clipStreamOf(x) && x.enabled !== false && (aiWatched(x) || faces.has(x.id))) want.set(x.id, sourceOf(x));
  for (const [id, b] of buffers) if (!recording.has(id) && want.get(id) !== b.source) { b.stop(); buffers.delete(id); } // not wanted, or wanted from another source
  for (const id of want.keys()) if (!buffers.has(id)) buffers.set(id, openBuffer(db.cameras.find(x => x.id === id)));
  // The AI's own stream's video, for the looks of a camera whose clips are cut from the other stream.
  const own = new Map(db.cameras.filter(x => x.enabled !== false && lookCopy(x)).map(x => [x.id, x]));
  for (const [id, b] of lookBuffers) { const x = own.get(id); if (!x || (x.ai?.stream || 'sub') !== b.stream) { b.stop(); lookBuffers.delete(id); } }
  for (const [id, x] of own) if (!lookBuffers.has(id)) lookBuffers.set(id, openLookBuffer(x));
}

// msg goes to the alert's own log and, with the camera's name, to the server log (`[clips]`); detail only to the
// server log: what an operator does not need but whoever looks after the server does.
const update = (alert, clip, msg, detail = '') => {
  alert.clip = { ...alert.clip, ...clip };
  if (msg) {
    alert.log.push({ t: Date.now(), msg });
    console.log(`[clips] ${db.cameras.find(c => c.id === alert.camId)?.name || alert.camId}, "${alert.title}": ${msg}${detail}`);
  }
  saveDb(); broadcast('alert-update', alertOut(alert));
};

// An alert's own clip inside a recording: from clipBefore before its frame (or where the recording begins), len long.
const shortFrom = (rec, a) => Math.max(a.time - clipBefore(a, rec.plan), rec.from);
const shortTo = (rec, a) => shortFrom(rec, a) + rec.plan.len;

// Start (or join) the recording for a new alert. Never throws: a clip is never worth losing the alert.
export function recordClip(alert) {
  try {
    const cam = db.cameras.find(x => x.id === alert.camId), c = cam && clipsOf(cam);
    if (!cam || !c.enabled || cam.enabled === false) return;
    const cur = recording.get(cam.id);
    if (cur) {
      cur.alerts.push(alert);
      cur.until = Math.min(cur.extFrom + Math.max(MAX_TOTAL_MS, cur.plan.ext + cur.plan.len), Math.max(cur.until, shortTo(cur, alert)));
      return update(alert, { status: 'recording' }, 'Recording video clip (joined the recording already running)');
    }
    if (recording.size >= MAX_RECORDING) return update(alert, { status: 'failed', error: 'Too many clips were recording at once.' }, 'No video clip: too many clips recording at once');
    // The camera's buffer; a camera that keeps none (its site wants no video from before the alert) gets one for
    // the length of this recording (reconcileBuffers stops it afterwards).
    const b = buffers.get(cam.id) || buffers.set(cam.id, openBuffer(cam)).get(cam.id);
    const plan = clipPlan(c), rec = { plan, alerts: [alert], frames: [], bytes: 0, stream: b.stream, ts: b.ts, cuts: [], shorts: new Map() };
    // Pre-roll: what the buffer holds from `back` before the alert's frame; of compressed video from the keyframe
    // before that, where a cut can start. The buffer's new items follow (tap), so the video goes on without a break.
    const wanted = alert.time - plan.back;
    let i0 = b.frames.findIndex(f => f.t >= wanted);
    if (i0 < 0) i0 = b.frames.length;
    if (b.ts) { const k = b.frames.findLastIndex((f, i) => i < i0 && f.key >= 0); if (k >= 0) i0 = k; }
    rec.frames = b.frames.slice(i0); rec.bytes = rec.frames.reduce((n, f) => n + f.data.length, 0);
    rec.from = rec.frames.length ? Math.max(wanted, rec.frames[0].t) : Date.now();
    // The extended video: the alert clip in its middle (pad before and after it).
    rec.extFrom = Math.max(rec.from, shortFrom(rec, alert) - plan.pad);
    rec.until = plan.ext ? rec.extFrom + plan.ext : shortTo(rec, alert);
    recording.set(cam.id, rec);
    update(alert, { status: 'recording' }, `Recording a video clip (${plan.len / 1000} s${plan.ext ? `, extended video ${plan.ext / 1000} s` : ''})`,
      `, from the ${b.stream} stream's ${b.ts ? 'own compressed video' : 'JPEG frames'}, the alert clip with ${Math.max(0, Math.round((alert.time - shortFrom(rec, alert)) / 1000))} s from before the alert`);
    const tap = f => { if (f.t <= rec.until && rec.bytes + f.data.length <= MAX_BYTES) { rec.frames.push(f); rec.bytes += f.data.length; } };
    b.taps.add(tap);
    const stop = () => b.taps.delete(tap);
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
  const clock = fmtT, first = rec.frames[0]?.t, last = rec.frames.at(-1)?.t;
  if (rec.frames.length < 2) {
    const s = cameraStatus(camId);
    return `No video was recorded: the camera's ${rec.stream} stream sent no pictures (stream ${s.status}${s.error ? ': ' + s.error : ''}${s.lastFrameAt ? ', last picture at ' + clock(s.lastFrameAt) : ''}).`;
  }
  return `No video of ${clock(from)} to ${clock(to)}: the recording has ${rec.ts ? 'video' : rec.frames.length + ' pictures'} from ${clock(first)} to ${clock(last)}, ${to < first ? 'the earlier video was no longer in memory' : from > last ? 'the stream sent no more after that' : 'the stream stalled in between'}.`;
}

// The recording's frames from `from` to `to` -> a saved MP4 with its marks: { file, seconds, marks }, and note: what
// the alert's log should say when the camera did not send all of it ('' when it did).
async function saveCut(camId, rec, from, to, name) {
  const prof = PROFILES[rec.stream];
  let cut;
  if (rec.ts) cut = tsCut(rec.frames, from, to);
  else {
    const part = rec.frames.filter(f => f.t >= from && f.t <= to);
    if (part.length >= 2) cut = { chunks: evenFrames(part, prof.fps), fps: prof.fps, t0: part[0].t, t1: part.at(-1).t, gap: part.reduce((g, f, i) => i ? Math.max(g, f.t - part[i - 1].t) : 0, 0) };
  }
  if (!cut) throw new Error(noVideo(camId, rec, from, to));
  const { t0, t1, gap } = cut;
  // In the videos folder of the site the recording's alerts belong to (config.js siteDir).
  const videos = siteDir(rec.alerts[0]?.siteId ?? db.cameras.find(c => c.id === camId)?.siteId, 'videos');
  const file = await encode(cut, path.join(videos, camId, name), prof.width);
  const marks = clipMarks(camId, t0, t1, rec.ts ? HELD_LAG_MS : 0);
  const seconds = Math.round((t1 - t0) / 1000), want = Math.round((to - from) / 1000);
  const note = seconds < want - 2 ? ` of ${want} s: the camera's stream sent no more video` : gap > 3000 ? `, frozen for ${Math.round(gap / 1000)} s where the camera's stream stalled` : '';
  return { file: path.relative(videos, file).split(path.sep).join('/'), seconds, marks, note };
}

// Save an alert's own clip (alerts whose clips start within a second of each other share one file). Resolves to
// whether it was saved.
function saveShort(camId, rec, a) {
  const from = shortFrom(rec, a);
  let cut = rec.cuts.find(x => Math.abs(x.from - from) < 1000);
  if (!cut) rec.cuts.push(cut = { from, clip: saveCut(camId, rec, from, from + rec.plan.len, `${a.time}.mp4`) });
  // from > a.time: the video of the alert's moment was no longer in memory (a late alert, or one that joined a
  // recording begun after it).
  return cut.clip.then(({ note, ...clip }) => { update(a, { status: 'saved', error: '', ...clip }, `Video clip saved (${clip.seconds} s${note})${from > a.time ? '. It starts after the moment of the alert: the earlier video was no longer in memory' : ''}`); sendClip(a); return true; }, e => {
    update(a, { status: 'failed', error: e.message }, `No video clip: ${e.message}`); return false;
  });
}

// The recording ended: every alert has its clip (saveShort); then the extended video, shared by its alerts.
async function finish(camId, rec) {
  const ok = await Promise.all(rec.alerts.map(a => rec.shorts.get(a))), saved = rec.alerts.filter((a, i) => ok[i]), lost = rec.alerts.filter((a, i) => !ok[i]);
  // An alert whose own seconds have no video (the stream stalled) gets what the recording does have, as its clip.
  if (lost.length) try {
    const { note, ...clip } = await saveCut(camId, rec, rec.from, rec.until, `${lost[0].time}.mp4`);
    for (const a of lost) { update(a, { status: 'saved', error: '', ...clip }, `Video clip saved from the video the camera did send (${clip.seconds} s${note}): none came in the alert's own seconds`); sendClip(a); }
  } catch { /* nothing else was recorded: the clip stays failed, with saveShort's reason */ }
  const last = Math.min(rec.frames.at(-1)?.t ?? rec.from, rec.until);
  if (!rec.plan.ext || !saved.length) return;
  if (last - rec.extFrom < rec.plan.len + 2000) { for (const a of saved) update(a, {}, 'No extended video: the camera sent no more video than the alert clip'); return; }
  try {
    const { note, ...extended } = await saveCut(camId, rec, rec.extFrom, rec.until, `${rec.alerts[0].time}-full.mp4`);
    for (const a of saved) update(a, { extended }, `Extended video saved (${extended.seconds} s${note})`);
  } catch (e) {
    for (const a of saved) update(a, {}, `No extended video: ${e.message}`);
  }
}

// JPEG frames ([{ t, data }]) on an even timeline of fps pictures a second: for each moment the frame that had arrived by then (the
// one before is repeated over a gap; of a burst only the last is kept). A second of the clip is then a second of
// what happened, so motion does not speed up and slow down, and the marks (timed the same way) stay on their objects.
export function evenFrames(frames, fps) {
  const step = 1000 / fps, t0 = frames[0].t, n = Math.round((frames.at(-1).t - t0) / step) + 1, out = [];
  for (let i = 0, k = 0; i < n; i++) {
    while (k + 1 < frames.length && frames[k + 1].t <= t0 + (i + 0.5) * step) k++;
    out.push(frames[k].data);
  }
  return out;
}

// A cut -> H.264 MP4, at most `width` wide. A keyframe every 2 s, so seeking in the player is instant. Returns the
// file written. cut.chunks is what ffmpeg reads: JPEGs, one per 1/cut.fps seconds, or compressed video (tsCut), of
// which cut.ss seconds are skipped and the seconds t0..t1 kept, at TS_FPS pictures a second (the last picture stays
// until t1: tpad).
function encode(cut, file, width) {
  const tmp = tempPath(file);
  const input = cut.fps ? ['-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(cut.fps), '-i', 'pipe:0']
    : [...TS_INPUT, '-ss', cut.ss.toFixed(3), '-t', ((cut.t1 - cut.t0) / 1000).toFixed(3)];
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...input,
      '-an', '-sn', '-dn', '-vf', `${cut.fps ? '' : `fps=${TS_FPS},tpad=stop_mode=clone:stop_duration=10,`}${fitScale(width)},format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(CRF), '-force_key_frames', 'expr:gte(t,n_forced*2)',
      '-movflags', '+faststart', '-f', 'mp4', '-y', tmp], { windowsHide: true });
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), ENCODE_TIMEOUT_MS);
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.stdin.on('error', () => { /* ffmpeg stopped early: its exit code reports it */ });
    p.on('error', e => { clearTimeout(timer); removeStored(tmp); reject(e); });
    p.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size < 1000) { removeStored(tmp); return reject(new Error(`encoding failed (${err.trim().split(/\r?\n/).pop() || 'ffmpeg exit ' + code})`)); }
      commitTempAsync(tmp, file, { unique: true }).then(resolve, reject); // tens of megabytes flushed to disk: not waited for on the server's thread
    });
    for (const chunk of cut.chunks) p.stdin.write(chunk);
    p.stdin.end();
  });
}

// Days a site's alert clips are kept, counted from the alert's time: the server's lock (config.js), else the site's
// setting, and never longer than the alert itself (ALERT_DAYS).
export const clipDays = siteId => Math.min(ALERT_DAYS, CLIP_DAYS_LOCK || siteSettings(siteId).clips.retentionDays);
// The files of an alert's clip (relative to the videos folder): the alert clip and its extended video.
export const clipFiles = clip => [clip?.file, clip?.extended?.file].filter(Boolean);
// Hourly: clips older than their site's clipDays() go (the alert keeps status 'deleted'), except those of an alert
// kept as evidence (alerts.js heldAlerts); files no alert points to and leftover temporary files go after an hour.
export function cleanupClips() {
  const refs = new Set(), now = Date.now(), held = heldAlerts();
  let changed = false;
  // Alerts of one look share their clip's files (one moment of one camera): a file goes only when every alert that
  // points to it is past its days, so an alert kept as evidence keeps its video whatever becomes of the others.
  const saved = db.alerts.filter(a => a.clip?.status === 'saved'), past = a => a.time < now - clipDays(a.siteId) * 864e5 && !held.has(a.id);
  for (const a of saved) if (!past(a)) for (const f of clipFiles(a.clip)) refs.add(f);
  for (const a of saved) {
    if (!past(a)) continue;
    for (const f of clipFiles(a.clip)) if (!refs.has(f)) removeStored(storedPath(a.siteId, 'videos', f));
    a.clip = { status: 'deleted', error: `Deleted after ${clipDays(a.siteId)} days` }; changed = true;
  }
  if (changed) saveDb();
  for (const site of db.sites) {
    const videos = siteDir(site.id, 'videos');
    let dirs; try { dirs = fs.readdirSync(videos, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { continue; } // nothing stored yet
    for (const d of dirs) {
      let files; try { files = fs.readdirSync(path.join(videos, d.name)); } catch { continue; } // removed meanwhile
      for (const f of files) {
        const full = path.join(videos, d.name, f);
        try { if (!refs.has(`${d.name}/${f}`) && Date.now() - fs.statSync(full).mtimeMs > 3600e3) removeStored(full); } catch { /* gone */ }
      }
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
