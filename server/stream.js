// Video pipelines. Each (camera, profile) pair gets at most one ffmpeg process that turns any source
// (RTSP H.264/H.265 from a DVR/NVR, HTTP MJPEG, a video file, a test pattern) into a stream of JPEG
// frames. Browsers, the AI analyzer and snapshot requests all share those frames. HTTP snapshot sources are
// polled instead (no ffmpeg); the AI can use a DVR/NVR's snapshots over remote or slow links (ai.stream 'snapshot').
// The AI's stream reads whichever live source of a DVR/NVR answers: RTSP, else HTTP (liveSources).
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG as ffmpegPath } from './config.js';
import { db, siteSettings, camDetect, aiWatched, camWidths } from './db.js';
import { recorderUrl, maskUrl } from './brands.js';
import { fitWidth, fitFrameAsync, DamageCheck, GW, GH, TRACK_W, TRACK_H } from './motion.js';
import { once } from './shared.js';
import { runOnce, endProcess, allEnded, stopRunner, END_GRACE_MS } from './runner.js';
import { cpuSeconds } from './cpu.js';

// Output profiles. 'sub' feeds the grid, 'main' the focused/HD view, 'ai' the analyzer, 'face' face recognition
// (faces.js), 'rec' the alert clips of a camera whose AI reads another stream (clips.js).
// fps: pictures a second, at most. The AI's are what its motion gate sees (analyzer.js): how often they come is how
// soon a movement is noticed; the AI itself is asked far less often (a camera's interval).
// keyframes: decode only an RTSP stream's keyframes, unless it is the camera's small sub-stream (keyframesOnly).
// asCome: the pictures are passed on as they come, never held back or repeated to make a steady rate (outputArgs).
// threads: how many threads ffmpeg's decoder, filters and JPEG encoder each get (default: one per CPU core). The AI's
// pipelines handle one small picture at a time, where more threads only cost: measured, one thread halves the CPU
// such an ffmpeg uses, on keyframes and on every frame alike.
// gray: [w, h] of a grayscale picture ffmpeg also makes of each frame (outputArgs): the AI's motion grid, the tracker's
// picture, and for face recognition the motion grid again (faces.js onFrame: a frame in which nothing moved is never decoded).
// copy: the pipeline makes no pictures; it only passes the camera's own compressed video on (`video` events).
export const PROFILES = {
  sub: { fps: 6, width: 640, q: 7, stream: 'sub', gray: [TRACK_W, TRACK_H] },
  main: { fps: 15, width: 1280, q: 4, stream: 'main' },
  ai: { fps: 4, width: 768, q: 4, stream: 'sub', keyframes: true, asCome: true, threads: 1, gray: [GW, GH] },
  face: { fps: 4, width: 1280, q: 3, stream: 'main', gray: [GW, GH] },
  rec: { copy: true, stream: 'sub' }
};
// The stream a camera's alert clips are cut from, by its site's clip settings; null when the site saves no clips.
export const clipStreamOf = cam => { const c = siteSettings(cam.siteId).clips; return c.enabled ? (c.stream === 'main' ? 'main' : 'sub') : null; };
// The camera's own compressed video (H.264/H.265, as MPEG-TS) for its alert clips, without decoding a frame: which
// profile's pipeline carries it (follow(..., onVideo)), or null when there is none (a source that is not RTSP, or a
// stream ffmpeg could not repack: noCopy; clips are then made from JPEG frames). The AI's pipeline carries it when
// it reads the clips' stream, so the AI and the clips of a camera share one connection to it and one ffmpeg; else
// the 'rec' pipeline, which only copies.
export function videoProfile(cam) {
  const stream = clipStreamOf(cam);
  try { if (!stream || noCopy.has(`${cam.id}:${stream}`) || sourceFor(cam, stream).type !== 'rtsp') return null; } catch { return null; }
  return aiWatched(cam) && (cam.ai?.stream || 'sub') === stream ? 'ai' : 'rec';
}
// Streams (camId:stream) whose compressed video ffmpeg could not pass on (COPY_FAILS starts in a row gave nothing,
// with the camera reachable): not tried again until the camera is saved or the server restarts.
const noCopy = new Set(), COPY_FAILS = 3;
// Whether the AI's pipeline passes its own stream's compressed video on too, while the camera's clips are cut from
// the other stream (owner, 2026-12-22: the main stream for the AI, the sub-stream for Live View and clips): the
// looks' videos are then cut from what the AI reads (clips.js lookBuffers), not from the clips' small video. No new
// connection: a second output of the AI's own ffmpeg, as for clips (COPY_ARGS).
export function lookCopy(cam) {
  const clip = clipStreamOf(cam), ai = cam.ai?.stream || 'sub';
  try { return !!clip && ai !== clip && ai !== 'snapshot' && aiWatched(cam) && !noCopy.has(`${cam.id}:${ai}`) && sourceFor(cam, ai).type === 'rtsp'; } catch { return false; }
}
// The AI polls HTTP snapshots every 5 s: the motion gate compares consecutive snapshots, and a remote recorder
// sends one JPEG per channel per 5 s instead of a continuous stream.
const AI_SNAPSHOT_FPS = 0.2;
// A camera whose own source is a snapshot URL is polled for the AI once a second.
const AI_POLL_FPS = 1;

// The HTTP JPEG snapshot URL of a camera, or null: a DVR/NVR channel's brand (or custom) snapshot template,
// the snapshot URI an ONVIF import stored (or one typed in) for an RTSP camera, or a snapshot camera's own URL.
export function snapshotUrl(cam) {
  if (cam.sourceType === 'snapshot') return cam.url || null;
  if (cam.sourceType === 'rtsp') return cam.snapUrl || null;
  if (cam.sourceType !== 'recorder') return null;
  const rec = db.recorders.find(r => r.id === cam.recorderId);
  return rec ? recorderUrl(rec, Number(cam.channel) || 1, 'snapshot') : null;
}

// The HTTP live video URL (MJPEG, FLV…) of a camera's main or sub stream, or null: a DVR/NVR channel's brand (or
// the recorder's own) HTTP stream template (brands.js recorderUrl), an RTSP camera's own HTTP stream URL, or for a
// camera an ONVIF import made, its recorder's own HTTP stream template at the camera's channel.
export function httpStreamUrl(cam, stream = 'sub') {
  const which = stream === 'main' ? 'http' : 'httpSub', rec = cam.recorderId && db.recorders.find(r => r.id === cam.recorderId);
  // An ONVIF recorder's web port is its ONVIF port (the one its snapshot URIs are pointed at: api.js).
  if (cam.sourceType === 'rtsp') return cam.httpUrl || (rec?.httpTemplate ? recorderUrl({ ...rec, httpPort: rec.onvifPort || rec.httpPort }, Number(cam.channel) || 1, which) : null);
  return cam.sourceType === 'recorder' && rec ? recorderUrl(rec, Number(cam.channel) || 1, which) : null;
}

// The web (HTTP) port of the recorder a camera belongs to, or 0: an ONVIF recorder's is its ONVIF port.
function webPort(cam) {
  const rec = cam.recorderId && db.recorders.find(r => r.id === cam.recorderId);
  return !rec ? 0 : Number(rec.brand === 'onvif' ? rec.onvifPort || rec.httpPort : rec.httpPort) || 80;
}
// The same RTSP stream carried inside HTTP on the device's web port ("RTSP over HTTP": ffmpeg -rtsp_transport http),
// or null: the RTSP URL with its port changed to the web port. ONVIF devices must offer it (ONVIF Streaming Spec,
// RTP/RTSP/HTTP/TCP), and many recorders of other makes do; it gets through where only the web port is forwarded.
export function rtspOverHttp(url, port) {
  const m = /^(rtsp:\/\/(?:[^@/]*@)?(?:\[[^\]]+\]|[^:/?#]+))(?::(\d+))?/i.exec(url || '');
  if (!m || !port || Number(m[2] || 554) === Number(port)) return null;
  return `${m[1]}:${port}${url.slice(m[0].length)}`;
}

// Where a camera's live pictures can come from (stream 'main' or 'sub'), in the order they are tried: its RTSP
// stream; then, over the recorder's web port, the same stream as RTSP over HTTP (rtspOverHttp, for a DVR/NVR channel
// or an ONVIF import), its HTTP live video (httpStreamUrl) and its HTTP snapshots, which the AI's pipeline asks for
// once a second (snapshotUrl). A camera that is not RTSP has only its own source. Each source's `via` names it for
// people (the camera's status, the log; VIA by kind). Throws when the camera has no source at all (sourceFor).
export const VIA = { rtsp: 'RTSP', tunnel: 'RTSP over HTTP', http: 'HTTP stream', snapshot: 'HTTP snapshots' };
export function liveSources(cam, stream = 'sub') {
  const first = sourceFor(cam, stream);
  if (first.type !== 'rtsp') return [first];
  const list = [{ ...first, via: VIA.rtsp }], tunnel = rtspOverHttp(first.url, webPort(cam)), http = httpStreamUrl(cam, stream), snap = snapshotUrl(cam);
  // base: the stream's own RTSP URL (keyframesOnly tells a sub stream from the main one by it).
  if (tunnel) list.push({ type: 'rtsp', url: tunnel, transport: 'http', base: first.url, via: VIA.tunnel });
  if (http) list.push({ type: 'http', url: http, via: VIA.http });
  if (snap) list.push({ type: 'snapshot', url: snap, via: VIA.snapshot });
  return list;
}

// ---------- source resolution ----------
export function sourceFor(cam, stream = 'main') {
  if (stream === 'snapshot') {
    const url = snapshotUrl(cam);
    if (!url) throw new Error('This camera has no HTTP snapshot URL: set one on the recorder (or camera), or use the sub stream for AI.');
    return { type: 'snapshot', url };
  }
  switch (cam.sourceType) {
    case 'recorder': {
      const rec = db.recorders.find(r => r.id === cam.recorderId);
      if (!rec) throw new Error('Recorder not found for this camera');
      const url = recorderUrl(rec, Number(cam.channel) || 1, stream)
        || (stream === 'sub' ? recorderUrl(rec, Number(cam.channel) || 1, 'main') : null);
      if (!url) throw new Error('No stream URL');
      return { type: 'rtsp', url, transport: rec.transport || 'tcp' };
    }
    case 'rtsp':
      return { type: 'rtsp', url: (stream === 'sub' && cam.subUrl) || cam.url, transport: cam.transport || 'tcp' };
    case 'mjpeg': return { type: 'http', url: cam.url };
    case 'snapshot': return { type: 'snapshot', url: cam.url };
    case 'file': return { type: 'file', url: cam.url };
    case 'demo': return { type: 'demo', url: 'testsrc2' };
    default: throw new Error('Unknown source type ' + cam.sourceType);
  }
}

// How much of an RTSP stream the AI's pipeline decodes. Its pictures are what the motion gate sees, so a movement is
// noticed only as soon as the next one comes.
//  - A camera's sub-stream (a stream of its own beside the main one: a small picture, cheap to decode): every frame,
//    so the gate gets up to PROFILES.ai.fps pictures a second and sees a movement within a quarter of a second.
//  - The main stream (a big picture; also a "sub" stream that is the main one, for want of another): only its
//    keyframes, the full pictures a camera sends every 1–4 s: far less CPU, but a movement is seen up to one
//    keyframe gap late, and one that begins and ends between two keyframes is not seen at all.
// The download is the same either way. Decoding every frame costs CPU (measured on a 704x480 stream at 15 frames a
// second: about 1.2% of a CPU core for H.264 and 1.5% for H.265, against 0.2% on keyframes), so it has a budget
// (watchMotionCost) and is given up while the server's CPU is full (easeLoad): such streams are on keyframes.
// An HTTP main stream the AI reads while RTSP cannot be reached (liveSources: FLV of a big picture) is on keyframes
// too; an MJPEG stream is all keyframes, so the same option leaves it whole.
const keyframesOnly = (prof, src, cam) => !!prof.keyframes && (src.type === 'rtsp' ? Date.now() < lightUntil || eased.has(cam.id) || prof.stream !== 'sub' || !ownSubStream(cam, src) : src.type === 'http' && prof.stream === 'main');
function ownSubStream(cam, src) { try { return sourceFor(cam, 'main').url !== (src.base || src.url); } catch { return true; } }
// The budget: all the ffmpegs that decode every frame may together use at most MOTION_CPU of the machine's CPU.
// metrics.js calls watchMotionCost with every sample (10 s), which measures what each of them used since the last
// one (cpu.js cpuSeconds, Linux: /proc; where that cannot be read there is no budget, only easeLoad). Over the budget OVER_SAMPLES
// times in a row (three minutes): the costliest streams go back to keyframes (eased; checkPlan starts them anew)
// until the rest fits. They stay there until the camera is saved or the server restarts, like noCopy.
const MOTION_CPU = 0.1, OVER_SAMPLES = 18;
const eased = new Set(); // camIds
let overRun = 0;
export const motionEased = () => eased.size;
export function watchMotionCost() {
  const now = Date.now(), used = []; // [{ p, cpu: CPU cores it used }]
  for (const p of pipelines.values()) {
    if (!p.everyFrame || !p.proc) continue;
    const sec = cpuSeconds(p.proc.pid); if (sec === null) return;
    const m = p.meter;
    if (m && m.pid === p.proc.pid && now > m.at) used.push({ p, cpu: (sec - m.sec) * 1000 / (now - m.at) });
    p.meter = { pid: p.proc.pid, sec, at: now };
  }
  const budget = MOTION_CPU * os.availableParallelism();
  let total = used.reduce((n, x) => n + x.cpu, 0);
  overRun = total > budget ? overRun + 1 : 0;
  if (overRun < OVER_SAMPLES) return;
  overRun = 0;
  const cut = [];
  for (const x of used.sort((a, b) => b.cpu - a.cpu)) { if (total <= budget) break; eased.add(x.p.camId); total -= x.cpu; cut.push(x.p.cam?.name || x.p.camId); }
  console.warn(`[stream] following movement on every frame took more than ${MOTION_CPU * 100}% of the server's CPU: the ${cut.length} costliest sub-stream${cut.length === 1 ? ' is' : 's are'} on keyframes from now on (${cut.join(', ')})`);
}
// Decoding every frame is also the first thing the server gives up when its CPU is full, whatever fills it (metrics.js
// calls easeLoad after three minutes at 90% or more): the AI's pipelines go back to keyframes (checkPlan starts them anew) for LIGHT_MS, and
// twice as long each time it happens again, up to a day. motionLight(): until when (0 = not now).
const LIGHT_MS = 30 * 60e3, LIGHT_MAX_MS = 24 * 3600e3;
let lightUntil = 0, lightHold = LIGHT_MS;
export const motionLight = () => (Date.now() < lightUntil ? lightUntil : 0);
// Whether the server itself takes fewer of a camera's frames now (keyframes only, to spare its CPU): its rate says
// nothing about the camera then (camera-health.js).
export const thinned = camId => Date.now() < lightUntil || eased.has(camId);
export function easeLoad() {
  const n = [...pipelines.values()].filter(p => p.everyFrame && p.proc).length;
  if (!n || Date.now() < lightUntil) return;
  lightUntil = Date.now() + lightHold;
  console.warn(`[stream] the server's CPU is full: the AI follows movement on keyframes only for the next ${Math.round(lightHold / 60e3)} minutes (${n} sub-stream${n === 1 ? ' was' : 's were'} decoded in full)`);
  lightHold = Math.min(LIGHT_MAX_MS, lightHold * 2);
}

// A camera's compressed video (MPEG-TS) on stdin: an alert clip's cut (clips.js encode) or one picture of it (grabOnce).
export const TS_INPUT = ['-fflags', '+genpts+discardcorrupt', '-f', 'mpegts', '-i', 'pipe:0'];
// How long a device on the network is waited for before it counts as not answering: ffmpeg's own wait (inputArgs)
// and the question asked before ffmpeg is started (answers).
const DEVICE_WAIT_MS = 10000, DEVICE_WAIT = String(DEVICE_WAIT_MS * 1000); // ffmpeg counts in microseconds
function inputArgs(src, keyOnly = false) {
  const lowLatency = ['-fflags', 'nobuffer', '-flags', 'low_delay'];
  switch (src.type) {
    case 'rtsp': return [...lowLatency, '-rtsp_transport', src.transport || 'tcp', '-timeout', DEVICE_WAIT, ...(keyOnly ? ['-skip_frame', 'nokey'] : []), '-i', src.url];
    // rw_timeout: a device that does not answer ends ffmpeg in 10 s, as RTSP's -timeout does (the AI then tries its next source).
    case 'http': return ['-rw_timeout', DEVICE_WAIT, '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', ...(keyOnly ? ['-skip_frame', 'nokey'] : []), '-i', src.url];
    case 'file': return ['-re', '-stream_loop', '-1', '-i', src.url];
    case 'demo': return ['-re', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=10'];
    case 'ts': return [...TS_INPUT, '-ss', (src.ss || 0).toFixed(3)]; // the picture `ss` seconds into the video on stdin
    case 'jpeg': return ['-f', 'image2pipe', '-use_wallclock_as_timestamps', '1', '-c:v', 'mjpeg', '-i', 'pipe:0']; // JPEGs on stdin (grabOnce: one, or a strip's)
    default: throw new Error('Unsupported input ' + src.type);
  }
}
// asCome: instead of fps= (which holds a frame back until the next one is in, and repeats one to fill a gap:
// keyframes arrive unevenly) keep at most one frame per 1/fps seconds and pass each on the moment it is decoded.
// gray: [w, h]: each frame also goes out on pipe 3 as a grayscale picture of that size, area-averaged (the AI's
// motion grid, like motion.js gridOf; the tracker's picture, like track.js gray), so neither decodes JPEGs in
// JavaScript (with 20+ AI cameras that decoding kept the server's main thread busy and every page slow).
// flush_packets (both outputs): each frame leaves at once, not when 32 KB have gathered, so the two stay in step.
// copy: the stream's video also goes out on pipe 4 as it came from the camera (MPEG-TS, no decoding, every frame:
// -skip_frame only tells the decoder what to skip), with the tables a player needs repeated at every frame, so the
// video can be cut at any keyframe (clips.js). filter_units takes every packet apart into its units and puts it
// together again (it removes none: no stream has a unit of type 63): a connection that begins in the middle of a
// picture hands ffmpeg a piece without a beginning first, which the MPEG-TS writer refuses, ending ffmpeg (seen on
// half the starts of a recorder's H.265 main stream, whose pictures are large and few); such a piece is dropped
// here instead. It reads H.264 and H.265.
const COPY_ARGS = ['-map', '0:v:0', '-c', 'copy', '-bsf:v', 'filter_units=remove_types=63', '-f', 'mpegts', '-mpegts_flags', '+pat_pmt_at_frames', '-flush_packets', '1', 'pipe:4'];
// Half-width video. A recorder's "lite" modes (4 MP lite 1280 x 1440, 1080p lite 960 x 1080, 5 MP lite 1280 x 1944)
// send every picture squeezed to half its width, to be shown twice as wide. Left as it comes, people and faces are
// half as wide as they are: the face detector found none of the people coming in at a door filmed this way (AMOCO
// Rosedale's FRONT DOOR, 2026-12-21: 1280 x 1440), and a plate's letters are half as wide for its reader. SQUEEZE is
// how many times wider a picture is to be shown, by its shape (ffmpeg's filter words): 2 for a picture 8 wide to 9
// high or 2 to 3, else 1. A camera turned on its side (9 to 16, 3 to 4) is not one of them.
const SQUEEZE = 'if(between(iw/ih,0.86,0.92)+between(iw/ih,0.64,0.69),2,1)';
// ffmpeg's scale for a picture at most `width` wide in its true shape (even height), and for one at its true width
// and own height (before a part of it is cut: the part's own shape says nothing about the camera's).
export const fitScale = width => `scale=w='min(${width},iw*${SQUEEZE})':h='trunc(ow*ih/(iw*${SQUEEZE})/2)*2'`;
const TRUE_WIDTH = `scale=w='iw*${SQUEEZE}':h=ih,`;
// threads: PROFILES threads (the JPEG encoder's here; the decoder's and the filters' are set in Pipeline.start).
function outputArgs(fps, width, q, asCome = false, gray = null, threads = 0) {
  const pick = asCome ? `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${(0.95 / fps).toFixed(3)})'` : `fps=${fps}`;
  const vfr = asCome ? ['-fps_mode', 'vfr'] : [], jpeg = [...vfr, ...(threads ? ['-threads', String(threads)] : []), '-q:v', String(q), '-flush_packets', '1', '-f', 'mjpeg', 'pipe:1'];
  if (!gray) return ['-an', '-sn', '-dn', '-vf', `${pick},${fitScale(width)}`, ...jpeg];
  return ['-filter_complex', `[0:v]${pick},split=2[j][g];[j]${fitScale(width)}[jo];[g]scale=${gray[0]}:${gray[1]}:flags=area,format=gray[go]`,
    '-map', '[jo]', ...jpeg, '-map', '[go]', ...vfr, '-flush_packets', '1', '-f', 'rawvideo', 'pipe:3'];
}

// Windows builds of ffmpeg print socket errors only as numbers ("Error number -138 occurred"): these are the
// Windows C runtime's errno values, named here so the checks below can match them.
const WIN_NET_ERRORS = { 107: 'Connection refused', 108: 'Connection reset', 110: 'No route to host', 118: 'Network is unreachable', 138: 'Connection timed out' };

// Translate ffmpeg's stderr into something a person can act on.
export function explainError(stderr) {
  const s = String(stderr || '').replace(/Error number -(\d+) occurred/g, (m, n) => WIN_NET_ERRORS[n] || m);
  // Match RTSP status text only: ffmpeg also prints the URL, and paths like /Streaming/Channels/401 contain the digits.
  if (/\b401 Unauthorized|Server returned 401|authorization failed/i.test(s)) return 'Login failed: check the username and password (401 Unauthorized).';
  if (/\b404 Not Found|Server returned 404/i.test(s)) return 'Stream path not found (404): wrong brand template, channel number or URL path.';
  if (/Connection refused/i.test(s)) return 'Connection refused: wrong IP or port, or RTSP is disabled on the device.';
  // Not a bare "timeout": ffmpeg echoes the input URL, and RTSP URLs carry "?timeout=…".
  if (/timed out/i.test(s)) return 'Timed out: the device is unreachable from this server (IP, port, firewall, VPN).';
  if (/No route to host|Network is unreachable|getaddrinfo|resolve/i.test(s)) return 'Network unreachable: check the host/IP.';
  if (/Invalid data found/i.test(s)) return 'The device answered but sent no playable video (check stream path).';
  if (/No such file/i.test(s)) return 'File not found on the server.';
  // ffmpeg ended without one picture: its last lines are then its progress line and "Conversion failed!", which say nothing.
  if (/received no packets|Could not open encoder before EOF|Output file is empty/i.test(s)) return 'No picture could be made: the video has none at the moment asked for, or none that can be decoded.';
  // Nor do its closing lines at the 'info' level: what it wrote, what the run cost (-benchmark), the encoder's totals.
  const last = s.trim().split(/[\r\n]+/).map(l => l.trim()).filter(l => l && !/^(frame=\s*\d+\s+fps=|bench: |\[(out|in)#|\[libx264 @|video:\d)/.test(l) && l !== 'Conversion failed!').slice(-2).join(' ');
  return last ? maskUrl(last).slice(0, 300) : 'Stream failed with no error message.';
}

function parseInfo(stderr) {
  const m = /Stream #\S+.*?Video: (\w+).*?, (\d{2,5})x(\d{2,5})/.exec(stderr);
  if (!m) return null;
  const fps = /, ([\d.]+) fps/.exec(stderr.slice(m.index));
  return { codec: m[1], width: +m[2], height: +m[3], fps: fps ? +fps[1] : null };
}

// A JPEG's width in pixels, from its frame header (SOF: FF C0-CF but C4, C8, CC), or 0.
export function jpegWidth(buf) {
  for (let i = 2; i + 9 < buf.length && buf[i] === 0xff;) {
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return buf.readUInt16BE(i + 7);
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return 0;
}

// Split a byte stream into JPEG frames (SOI 0xFFD8 ... EOI 0xFFD9).
// A frame comes in several chunks: they are only gathered until one can hold the frame's end, then joined and
// searched once (joining and searching the whole frame again at every chunk kept the server's main thread busy).
const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);
class JpegSplitter {
  constructor(onFrame) { this.parts = []; this.size = 0; this.onFrame = onFrame; }
  push(chunk) {
    // Inside a frame (the kept bytes start at its SOI): its end is in this chunk, or split over the last byte and this one.
    const last = this.parts.at(-1), open = this.size > 0;
    this.parts.push(chunk); this.size += chunk.length;
    if (open && !chunk.includes(EOI) && !(last.at(-1) === 0xff && chunk[0] === 0xd9)) { if (this.size > 8e6) this.keep(null); return; }
    let buf = this.parts.length > 1 ? Buffer.concat(this.parts, this.size) : chunk;
    for (;;) {
      const s = buf.indexOf(SOI);
      if (s < 0) return this.keep(null);
      const e = buf.indexOf(EOI, s + 2);
      if (e < 0) return this.keep(buf.subarray(s));
      this.onFrame(Buffer.from(buf.subarray(s, e + 2)));
      buf = buf.subarray(e + 2);
    }
  }
  keep(rest) { this.parts = rest?.length ? [rest] : []; this.size = rest?.length || 0; }
}

// One-shot frame grab: used for connection tests, channel scans and snapshots when no pipeline is running.
// region: [x, y, w, h] as fractions of the picture: only that part of the source's full-size picture, at its own
// size but at least `width` wide and at most twice that (the plate close-up, analyzer.js readPlates).
// One picture of a live stream is its first keyframe: the first frames of a stream joined mid-way decode to an
// even gray picture (MOBIL, 2026-12-21: 20 of 20 cameras with no stream running, so the staff area and zone editors
// and a recorder's channel list showed gray for them; until then only a region waited for the keyframe).
// A source of type 'ts' ({ chunks, ss }: compressed video the server already holds, clips.js heldVideo) is decoded
// from memory: no connection to the camera.
// strip: { frames, seconds, cols }: instead of one picture, `frames` pictures evenly over `seconds` of the video (from
// its start), each the region `width` wide, laid out left to right and top to bottom, `cols` to a row, in one JPEG
// with nothing between them (the moments of a look's video, analyzer.js lookClip: stripVideo makes the video of
// them). Not for snapshots. A source of type 'jpegs' ({ jpegs: [JPEG] }: pictures
// the server already has, one per moment) is tiled the same way, each picture one moment.
// follow: for such a strip of pictures, where the region is cut in each of them ([[x, y]]: its top left corner in
// the first picture, the second..., fractions; the region gives the size): a cut that moves with what it shows from
// picture to picture (a person's track, analyzer.js trackSheet).
export function grabOnce(src, { width = 1280, timeoutMs = 15000, region = null, strip = null, follow = null } = {}) {
  if (src.type === 'snapshot') return fetchSnapshot(src.url, timeoutMs).then(jpeg => region ? ffmpegOnce({ type: 'jpeg' }, width, timeoutMs, jpeg, region) : { jpeg: fitWidth(jpeg, width), info: null });
  if (src.type === 'jpegs') return ffmpegOnce({ type: 'jpeg' }, width, timeoutMs, Buffer.concat(src.jpegs), region, strip, follow);
  return ffmpegOnce(src, width, timeoutMs, src.type === 'ts' ? Buffer.concat(src.chunks) : null, region, strip);
}
// One picture from the first of these sources (liveSources) that gives one. When several were tried, the error
// names what each failed with.
export async function grabFirst(sources, opts) {
  const errs = [];
  for (const s of sources) {
    try { return await grabOnce(s, opts); } catch (e) { errs.push(sources.length > 1 ? `${s.via || VIA[s.type] || s.type}: ${e.message}` : e.message); }
  }
  throw new Error(errs.join(' · ') || 'No source');
}
// What the ffmpegs run once used of the CPU, in seconds since the server started, by what they made: a look's video
// (stripVideo), a look's moments (a strip of a camera's video, a shopper's track sheet), a close-up (a region cut
// large), a single picture (a camera's test, a snapshot fitted). ffmpeg says it itself as it ends (-benchmark, a
// line at its 'info' level: "bench: utime=0.109s stime=0.078s"); one that was ended early says nothing and counts
// for nothing here. The System tab's CPU split divides these programs' CPU by it (metrics.js cpuByWork).
const spent = { video: 0, moments: 0, closeup: 0, picture: 0 };
function count(what, err) { const m = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(err || ''); if (m) spent[what] += +m[1] + +m[2]; }
export const onceCost = () => ({ ...spent });

// input: what to feed on stdin (a fetched snapshot to cut a region from, or held video). strip: grabOnce's.
// ffmpeg is started by the server's helper process (runner.js runOnce), not on the server's thread.
async function ffmpegOnce(src, width, timeoutMs, input = null, region = null, strip = null, follow = null) {
  // Where the region's top left corner is: its own, or with follow each picture's (n: the picture's number, from 0).
  const corner = (k, side) => follow ? `'${side}*(${follow.map((p, n) => `${p[k].toFixed(4)}*eq(n,${n})`).join('+')})'` : `${side}*${region[k].toFixed(4)}`;
  const crop = region ? `${TRUE_WIDTH}crop=iw*${region[2].toFixed(4)}:ih*${region[3].toFixed(4)}:${corner(0, 'iw')}:${corner(1, 'ih')},` : '';
  // A strip's pictures: one every seconds/frames from the start (of JPEGs on stdin: each one), each exactly `width`
  // wide, tiled (the last row is padded when the video ends sooner). Of held video the start is `ss` seconds in, and
  // those seconds are skipped inside the filter, before the moments are picked (cut): ffmpeg applies an output's -ss
  // after the last filter, here to the finished strips. The first strip then began at the video's own start (the
  // keyframe before the moments asked for) and was dropped for it, and the next one was sent: moments up to 3 s
  // late, white where the video ended; and no picture at all, ffmpeg's "Conversion failed!", when the video ended
  // before a second strip began (MOBIL, 2026-12-21: 60 of 1,606 strips since that night's restart).
  const cut = strip && src.type === 'ts';
  const size = strip ? `${cut ? `trim=start=${(src.ss || 0).toFixed(3)},setpts=PTS-STARTPTS,` : ''}${src.type === 'jpeg' ? '' : `fps=${(strip.frames / strip.seconds).toFixed(4)},`}${crop || TRUE_WIDTH}scale=${width}:-2:flags=lanczos,tile=${strip.cols}x${Math.ceil(strip.frames / strip.cols)}:padding=0`
    : region ? `${crop}scale='min(max(iw,${width}),${width * 2})':-2:flags=lanczos` : fitScale(width);
  const args = ['-hide_banner', '-benchmark', '-loglevel', 'info', ...inputArgs(cut ? { ...src, ss: 0 } : src, !!region || !strip).filter(a => a !== '-re'), // one picture of a live stream: its first keyframe (grabOnce)
    '-frames:v', '1', '-an', '-vf', size, '-q:v', region ? '2' : '4', '-f', 'mjpeg', 'pipe:1'];
  const r = await runOnce(ffmpegPath, args, { input, timeoutMs });
  count(strip ? 'moments' : region ? 'closeup' : 'picture', r.err);
  // What is fed on stdin is the server's own: no device is waited for, the server is busy.
  if (r.timedOut) throw new Error(input ? `Not made within ${timeoutMs / 1000} s: the server is busy (it is cut from video and pictures the server already holds).` : explainError(r.err + '\ntimed out'));
  if (r.out.length > 100) return { jpeg: r.out, info: parseInfo(r.err) };
  throw new Error(explainError(r.err));
}

// A strip's picture as a video (the look's video, analyzer.js lookClip): its moments one after the other, an H.264
// MP4 as a vision model takes one. jpeg: a strip (grabOnce), with whatever was drawn on it since;
// strip: its { frames, cols }. Each moment is shown for one whole second, whatever time lies between two of them: a
// model reads a video at about one picture a second (Google's Gemini: 1 a second unless its own API is told
// otherwise, which a call through OpenRouter cannot do), so at the strip's own speed it would see every third moment
// of a movement that takes a second in all. The file has VIDEO_FPS pictures a second, each moment repeated: a video
// of one picture a second is one some readers do not take. Written to a temporary file (an MP4 a reader can open
// from its start needs a file to be finished in) and read back; resolves the MP4.
// fill: [[k, g]]: moment k shows moment g's picture (the camera's video was damaged at k: analyzer.js lookClip); the
// tile is copied over it before the pictures are taken apart (format=auto: in the picture's own format; overlay's
// default changed the copied tile's brightness, full range read as limited).
const VIDEO_FPS = 5;
let videos = 0;
export async function stripVideo(jpeg, { frames, cols, fill = [] }, timeoutMs = 15000) {
  const file = path.join(os.tmpdir(), `look-${process.pid}-${++videos}.mp4`), rows = Math.ceil(frames / cols);
  const copy = fill.map(([k, g], i) => `split[a${i}][b${i}];[b${i}]crop=iw/${cols}:ih/${rows}:iw/${cols}*${g % cols}:ih/${rows}*${Math.floor(g / cols)}[c${i}];[a${i}][c${i}]overlay=main_w/${cols}*${k % cols}:main_h/${rows}*${Math.floor(k / cols)}:format=auto,`).join('');
  const args = ['-hide_banner', '-benchmark', '-loglevel', 'info', '-nostats', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-an',
    '-vf', `${copy}untile=${cols}x${rows},setpts=N/TB,tpad=stop_mode=clone:stop_duration=1,fps=${VIDEO_FPS},format=yuv420p`, '-frames:v', String(frames * VIDEO_FPS),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart', '-f', 'mp4', '-y', file];
  try {
    const r = await runOnce(ffmpegPath, args, { input: jpeg, timeoutMs });
    count('video', r.err);
    if (r.timedOut) throw new Error(`Not made within ${timeoutMs / 1000} s: the server is busy (it is made from pictures the server already holds).`);
    const mp4 = await fs.promises.readFile(file).catch(() => null);
    if (!(mp4?.length > 1000)) throw new Error(explainError(r.err));
    return mp4;
  } finally { fs.promises.unlink(file).catch(() => { /* never written */ }); }
}

// Whether a network camera's address takes a connection at all, asked before a stream's ffmpeg is started
// (Pipeline start). False only when nothing answered within DEVICE_WAIT_MS, the time ffmpeg itself would have
// waited before saying "timed out"; a refused connection, a name that does not resolve and everything else is left
// to ffmpeg, which says what it is. One connection asks for every stream of that address (once: those that ask
// together, and those that ask within ANSWER_KEEP_MS of the answer).
// Why: a recorder that cannot be reached had an ffmpeg started for each of its streams at every retry, about one
// start a second for MOBIL's 22 streams while its store was offline (2026-12-21), the retries of all of them at the
// same moments. Each start holds the server's thread (runner.js says why). Measured that afternoon: the thread held
// up 1.5 s at a time at the median and up to 4.6 s, and 70 of AMOCO ROSEDALE's 481 moving frames in 3 minutes
// thrown away unread by face recognition, each time right after a long hold-up. That these starts were the cause
// of the longest ones is concluded from their number and timing, not measured apart from the looks' videos' starts.
// It also spares the store's router, which blocks an address that opens many connections (README: after a restart
// on MOBIL).
const ANSWER_KEEP_MS = 3000;
function answers(url) {
  let host, port;
  try { const u = new URL(url); host = u.hostname.replace(/^\[|\]$/g, ''); port = Number(u.port) || { 'rtsp:': 554, 'rtsps:': 322, 'https:': 443 }[u.protocol] || 80; } catch { return Promise.resolve(true); }
  if (!host) return Promise.resolve(true);
  return once(`answers:${host}:${port}`, () => new Promise(resolve => {
    const s = net.connect({ host, port });
    const done = ok => { s.destroy(); resolve(ok); };
    s.setTimeout(DEVICE_WAIT_MS, () => done(false)); s.once('connect', () => done(true)); s.once('error', () => done(true));
  }), ANSWER_KEEP_MS);
}

// HTTP login for snapshot URLs with user:pass@: Basic or Digest (MD5 / SHA-256, qop=auth), whichever the device
// asks for. The last challenge per device and user is kept, so a poll normally takes one request; the first
// request goes without credentials, so learning the scheme never counts as a failed login on the recorder.
const challenges = new Map(); // origin|user -> { challenge, nc }

function authHeader(entry, user, pass, uri) {
  const c = entry.challenge;
  if (!/^\s*digest/i.test(c)) return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  const p = Object.fromEntries([...c.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)].map(m => [m[1].toLowerCase(), m[2] ?? m[3]]));
  const h = s => crypto.createHash(/sha-256/i.test(p.algorithm || '') ? 'sha256' : 'md5').update(s).digest('hex');
  const qop = (p.qop || '').split(',').map(x => x.trim()).includes('auth') ? 'auth' : '';
  const nc = (++entry.nc).toString(16).padStart(8, '0'), cnonce = crypto.randomBytes(8).toString('hex');
  const ha1 = h(`${user}:${p.realm}:${pass}`), ha2 = h(`GET:${uri}`);
  const response = h(qop ? `${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}` : `${ha1}:${p.nonce}:${ha2}`);
  return `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}"`
    + (p.algorithm ? `, algorithm=${p.algorithm}` : '') + (p.opaque !== undefined ? `, opaque="${p.opaque}"` : '')
    + (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : '');
}

// fetch's own failures (no answer in time, refused, a name that does not resolve), in the words explainError gives
// ffmpeg's; the errors fetchSnapshot words itself pass as they are.
function fetchFailure(e) {
  const code = e?.cause?.code || '';
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || /ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/.test(code)) return new Error('Timed out: the device is unreachable from this server (IP, port, firewall, VPN).');
  if (code === 'ECONNREFUSED') return new Error('Connection refused: wrong IP or HTTP port, or the web port is not forwarded to the device.');
  if (/ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/.test(code)) return new Error('Network unreachable: check the host/IP.');
  if (e?.message === 'fetch failed') return new Error(`The device's web port did not answer (${code || e.cause?.message || 'no reply'}).`);
  return e;
}
async function fetchSnapshot(rawUrl, timeoutMs = 10000) {
  try { return await fetchJpeg(rawUrl, timeoutMs); } catch (e) { throw fetchFailure(e); }
}
async function fetchJpeg(rawUrl, timeoutMs) {
  const u = new URL(rawUrl);
  const user = decodeURIComponent(u.username), pass = decodeURIComponent(u.password);
  u.username = ''; u.password = '';
  const key = `${u.origin}|${user}`, uri = u.pathname + u.search, signal = AbortSignal.timeout(timeoutMs);
  const send = entry => fetch(u, { headers: entry ? { Authorization: authHeader(entry, user, pass, uri) } : {}, signal });
  let entry = user ? challenges.get(key) : null;
  let res = await send(entry);
  const fresh = res.status === 401 && user && res.headers.get('www-authenticate');
  // Answer the device's challenge once: on the first request, or when it changed (a new nonce). The same challenge
  // refused again means a wrong password: no second try, so a poll costs at most one failed login.
  if (fresh && fresh !== entry?.challenge) {
    await res.body?.cancel();
    challenges.set(key, entry = { challenge: fresh, nc: 0 });
    res = await send(entry);
  }
  if (res.status === 401) { challenges.delete(key); throw new Error('Login failed (401): check the username and password.'); }
  if (!res.ok) throw new Error(res.status === 404 ? 'Snapshot URL not found (404): wrong path, channel number or HTTP port.' : `HTTP ${res.status} from snapshot URL`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('The device answered without a JPEG image: check the snapshot URL and HTTP port.');
  return buf;
}

// ---------- long-running pipeline ----------
class Pipeline extends EventEmitter {
  constructor(key, cam, profileName) {
    super();
    this.setMaxListeners(0);
    Object.assign(this, { key, camId: cam.id, profileName, subs: 0, status: failed.has(key) ? 'error' : 'starting', error: failed.get(key) || '',
      lastFrame: null, lastGray: null, lastFrameAt: 0, startedAt: 0, stalled: false, frames: 0, bytes: 0, proc: null, retry: 0, idleTimer: null, stopped: false,
      plan: '', copyFails: 0, everyFrame: false, meter: null, // meter: watchMotionCost's last reading of this ffmpeg's CPU time
      damage: new DamageCheck(), damaged: 0, heardAt: 0, // damaged: the pictures not passed on; heardAt: when the last picture came, damaged or not
      // The AI's live sources (liveSources): via, the one it reads now (an index); chainLen, how many it has; srcVia,
      // the name of the one read now; gotFrame, it gave a picture since it started; tried, what each failed with this round (fail);
      // probeTimer, the check for RTSP (probe).
      via: 0, chainLen: 1, srcVia: '', streamName: '', gotFrame: false, tried: [], probeTimer: null, probing: false });
    this.start();
  }
  get cam() { return db.cameras.find(c => c.id === this.camId); }
  setStatus(status, error = '') {
    // A pipeline that was stopped no longer speaks for its stream (failed).
    if (!this.stopped) { if (status === 'error') failed.set(this.key, error); else if (status === 'live') failed.delete(this.key); }
    if (this.status === status && this.error === error) return;
    this.status = status; this.error = error;
    this.emit('status', { key: this.key, status, error });
  }
  // gray: the frame's grayscale picture when ffmpeg made it (PROFILES gray), else null. A damaged picture (motion.js
  // DamageCheck) goes to nobody: not to the AI, the trackers, the cash watch or face recognition, and it is not the
  // camera's latest one. The stream is alive by it all the same.
  frame(buf, gray = null) {
    if (!this.gotFrame && this.via > 0) console.warn(`[stream] ${this.cam?.name || this.camId}: RTSP cannot be reached; the AI reads its ${this.srcVia} instead`);
    this.gotFrame = true; this.tried = []; roundErrors.delete(this.key);
    this.heardAt = Date.now(); this.frames++; this.bytes += buf.length; this.retry = 0;
    if (this.damage.damaged(gray, this.heardAt)) { this.damaged++; streamCounts.damaged++; if (this.status !== 'live') this.setStatus('live'); return; }
    this.lastFrame = buf; this.lastGray = gray; this.lastFrameAt = this.heardAt;
    // The width of the AI's pictures as they come (db.js camDetect: an automatic frame width is this), read from the
    // first picture since ffmpeg started.
    if (this.profileName === 'ai' && !this.sized) { const w = jpegWidth(buf); if (w) { camWidths.set(this.camId, w); this.sized = true; } }
    if (this.status !== 'live') this.setStatus('live');
    this.emit('frame', buf, gray);
  }
  // A piece of the camera's compressed video (a pipeline with a copy output). first: the first piece since ffmpeg
  // started, so what follows does not continue what came before. A pipeline that makes no pictures is alive by it.
  video(chunk, first) {
    this.bytes += chunk.length; this.copyFails = 0;
    if (PROFILES[this.profileName].copy) { this.lastFrameAt = Date.now(); this.retry = 0; if (this.status !== 'live') this.setStatus('live'); }
    this.emit('video', chunk, first);
  }
  // What this pipeline reads and makes, by the settings as they are now: { prof, src, copy, keyOnly, plan }. plan
  // names all of it in one string; a running pipeline whose plan is no longer this one is started anew (checkPlan).
  resolve(cam) {
    const prof = { ...PROFILES[this.profileName] };
    if (this.profileName === 'ai') {
      prof.width = camDetect(cam).frameCap; prof.stream = cam.ai?.stream || 'sub';
      if (prof.stream === 'snapshot') prof.fps = AI_SNAPSHOT_FPS;
    }
    if (this.profileName === 'face') {
      // A camera whose AI uses recorder snapshots (remote link) gets its faces from snapshots too.
      const f = siteSettings(cam.siteId).faces;
      prof.fps = f.fps || prof.fps; prof.width = f.frameWidth || prof.width;
      prof.stream = cam.ai?.stream === 'snapshot' ? 'snapshot' : f.stream || 'main';
      if (prof.stream === 'snapshot') prof.fps = AI_SNAPSHOT_FPS;
    }
    if (this.profileName === 'rec') prof.stream = clipStreamOf(cam) || prof.stream;
    // The AI reads its stream from whichever live source answers (liveSources): the one at `via`.
    const chain = this.profileName === 'ai' && prof.stream !== 'snapshot' ? liveSources(cam, prof.stream) : [sourceFor(cam, prof.stream)];
    const from = chain[Math.min(this.via, chain.length - 1)];
    // A camera that is itself a snapshot URL is asked for one picture a second for the AI, not for as many as a
    // stream would give it.
    if (this.profileName === 'ai' && from.type === 'snapshot') prof.fps = Math.min(prof.fps, AI_POLL_FPS);
    const src = { ...from, fps: prof.fps };
    // The compressed video goes along when this is the pipeline the camera's clips read it from (videoProfile), or
    // the AI's own while the clips read the other stream (lookCopy: for the looks' videos).
    const copy = src.type === 'rtsp' && (videoProfile(cam) === this.profileName || (this.profileName === 'ai' && lookCopy(cam)));
    const keyOnly = keyframesOnly(prof, src, cam);
    return { prof, src, copy, keyOnly, chainLen: chain.length, plan: JSON.stringify([src.type, src.url, src.transport, prof.fps, prof.width, copy, keyOnly, chain.length]) };
  }
  start() {
    if (this.stopped) return;
    const cam = this.cam;
    if (!cam) return this.setStatus('error', 'Camera deleted');
    let prof, src, copy, keyOnly;
    try { ({ prof, src, copy, keyOnly, chainLen: this.chainLen, plan: this.plan } = this.resolve(cam)); } catch (e) { return this.setStatus('error', e.message); }
    this.srcVia = src.via || VIA[src.type]; this.streamName = prof.stream; this.gotFrame = false;
    clearInterval(this.probeTimer); this.probeTimer = this.via > 0 ? setInterval(() => this.probe(), PROBE_MS) : null;
    if (!failed.has(this.key)) this.setStatus('starting'); // one that failed stays 'error' while it tries again
    this.everyFrame = !!prof.keyframes && src.type === 'rtsp' && !keyOnly; // what easeLoad can take back
    if (src.type === 'snapshot') return this.pollSnapshots(src, prof);
    if (prof.copy && !copy) return this.setStatus('error', 'This camera has no compressed video to keep for alert clips.');
    const gray = prof.gray || null, threads = prof.threads ? String(prof.threads) : '';
    const args = ['-hide_banner', '-loglevel', 'error', ...(threads ? ['-filter_complex_threads', threads, '-threads', threads] : []), ...inputArgs(src, keyOnly),
      ...(prof.copy ? [] : outputArgs(prof.fps, prof.width, prof.q, !!prof.asCome, gray, prof.threads)), ...(copy ? COPY_ARGS : [])];
    // A camera on the network is first asked whether its address answers at all (answers): one that does not fails
    // as ffmpeg would have said after the same wait, with no ffmpeg started for it.
    if (src.type !== 'rtsp' && src.type !== 'http') return this.run(cam, prof, args, copy);
    answers(src.url).then(ok => { if (this.stopped || this.proc) return; if (ok) this.run(cam, prof, args, copy); else this.fail(explainError('timed out')); });
  }
  // The stream's ffmpeg, and what is done with what it sends.
  run(cam, prof, args, copy) {
    const gray = prof.gray || null, size = gray ? gray[0] * gray[1] : 0;
    this.startedAt = Date.now(); this.stalled = false; this.sized = false;
    // Pipes: 0 in (window sources), 1 JPEG frames, 2 messages, 3 grayscale pictures, 4 the compressed video.
    const p = this.proc = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', gray ? 'pipe' : 'ignore', copy ? 'pipe' : 'ignore'] });
    let first = true; // no compressed video has come from this ffmpeg yet
    if (copy) {
      p.stdio[4].on('data', d => { if (this.proc === p) { this.video(d, first); first = false; } });
      p.stdio[4].on('error', () => {});
    }
    // JPEGs and grayscale pictures come in the same order on two pipes and are paired up by their number (n); should
    // the pictures stop coming, frames go on without one (their users then decode the JPEG themselves). By number: one
    // left out on either side (the server's thread held up while the other pipe ran ahead) would else pair every
    // later frame with its neighbour's picture, and a damaged one with a good one's.
    const jpegs = [], grays = [], came = { jpegs: 0, grays: 0 };
    const pair = () => {
      while (jpegs.length && grays.length) {
        if (grays[0].n < jpegs[0].n) { grays.shift(); continue; } // its frame went on without it
        const j = jpegs.shift();
        this.frame(j.buf, grays[0].n === j.n ? grays.shift().buf : null);
      }
      while (jpegs.length > 3) this.frame(jpegs.shift().buf);
      if (grays.length > GRAYS_KEPT) grays.splice(0, grays.length - GRAYS_KEPT);
    };
    // What ffmpeg says before its first picture is about the start (a stream joined between two keyframes: the
    // frames that cannot be decoded yet); once pictures come it is dropped, so that a stream that ends later is
    // explained by what was said then.
    let err = '', started = false;
    const split = new JpegSplitter(b => { if (!started) { started = true; err = ''; } if (!gray) return this.frame(b); jpegs.push({ n: came.jpegs++, buf: b }); pair(); });
    if (gray) {
      let gbuf = Buffer.alloc(0);
      p.stdio[3].on('data', d => {
        gbuf = gbuf.length ? Buffer.concat([gbuf, d]) : d;
        while (gbuf.length >= size) { grays.push({ n: came.grays++, buf: new Uint8Array(gbuf.subarray(0, size)) }); gbuf = gbuf.subarray(size); }
        pair();
      });
      p.stdio[3].on('error', () => {});
    }
    p.stdout.on('data', d => split.push(d));
    p.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-4000); });
    p.on('error', e => this.setStatus('error', e.message));
    p.on('close', () => {
      if (this.proc !== p) return;
      this.proc = null;
      if (this.stopped) return;
      // With the compressed video going along, ffmpeg gave up several times in a row without passing any of it on,
      // and not because the camera was unreachable (a codec that does not go into MPEG-TS): the stream goes on
      // without it (noCopy), the AI keeps its pictures, and the camera's clips are made of JPEG frames (clips.js).
      if (copy && first && !this.stalled && err && !UNREACHABLE.test(explainError(err)) && ++this.copyFails >= COPY_FAILS) {
        noCopy.add(`${cam.id}:${prof.stream}`);
        console.warn(`[stream] ${cam.name}: the ${prof.stream} stream's compressed video cannot be kept for alert clips (${explainError(err)}); its clips are made of JPEG frames instead`);
      }
      this.fail(this.stalled ? `No video from the device for ${STALL_MS / 1000} s; reconnecting.` : explainError(err || 'stream ended'));
    });
  }
  // The source failed with msg. One that gave pictures since it started is connected again after the backoff. One
  // that gave none makes way for the camera's next live source (liveSources) at once, and after the last one the
  // first is tried again after the backoff. With more than one source the error names what each failed with; while
  // a round is under way the last whole round's error stays (roundErrors: also through a reconnect by the AI's
  // watchdog, which starts a new pipeline), so the status does not change at every source.
  fail(msg) {
    if (this.chainLen > 1) {
      this.tried.push(`${this.srcVia}: ${msg}`);
      const all = this.tried.join(' · '), last = this.gotFrame || this.via >= this.chainLen - 1, prior = roundErrors.get(this.key);
      msg = last || !prior ? all : prior;
      if (last && !this.gotFrame) roundErrors.set(this.key, all);
      // A change of source is no change of settings: plan '' keeps checkPlan from taking it for one (it would start
      // the stream afresh, forgetting what it failed with and skipping the backoff) until start() plans the new source.
      if (!this.gotFrame) {
        this.plan = '';
        if (!last) { this.setStatus('error', msg); this.via++; clearTimeout(this.restartTimer); this.restartTimer = setTimeout(() => this.start(), 500); return; }
        this.via = 0;
      }
      this.tried = [];
    }
    this.setStatus('error', msg);
    this.scheduleRestart();
  }
  // While the AI reads an HTTP source because RTSP failed, its RTSP stream is tried once every PROBE_MS (one picture,
  // on the side, while the HTTP source goes on delivering). When it answers, the pipeline is started anew, on RTSP
  // first (its followers move to the new one, as in checkPlan).
  async probe() {
    const cam = this.cam;
    if (!cam || this.probing || this.stopped || this.status !== 'live') return;
    let rtsp; try { rtsp = liveSources(cam, this.streamName)[0]; } catch { return; }
    this.probing = true;
    try { await grabOnce(rtsp, { width: 320, timeoutMs: 10000 }); } catch { return; } finally { this.probing = false; }
    if (this.stopped) return;
    console.log(`[stream] ${cam.name}: RTSP answers again; the AI goes back to it`);
    this.stop(); this.emit('closed');
  }
  // The settings this pipeline was started for changed (a site's clips switched on or to another stream, the AI's
  // frame width): it is started anew, and its followers move to the new one (follow).
  checkPlan() {
    const cam = this.cam; if (!cam || this.stopped || !this.plan) return;
    let plan; try { ({ plan } = this.resolve(cam)); } catch { return; }
    if (plan !== this.plan) { this.stop(); this.emit('closed'); }
  }
  // A device can keep the connection open and stop sending video (or ffmpeg can hang): ffmpeg's own timeout
  // does not always fire, so a pipeline without a frame for STALL_MS is killed and restarts with backoff.
  // Not while a window source reports why it has no picture (minimized, closed): ffmpeg is only waiting for it.
  checkStall() {
    if (!this.proc || Date.now() - Math.max(this.lastFrameAt, this.heardAt, this.startedAt) < STALL_MS) return;
    this.stalled = true; streamCounts.stalls++; this.proc.kill('SIGTERM'); // its 'close' restarts it; still there after END_GRACE_MS: killed
    const p = this.proc; setTimeout(() => { if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL'); }, END_GRACE_MS);
  }
  // Failed snapshots wait with the same backoff as ffmpeg restarts: polling a wrong password several times a
  // second makes many DVRs/NVRs lock the account, which takes every channel of that recorder offline.
  pollSnapshots(src, prof) {
    const tick = async () => {
      if (this.stopped) return;
      let delay = Math.max(250, 1000 / prof.fps);
      try {
        const jpeg = await fetchSnapshot(src.url);
        // Recorder snapshots come at full resolution: the AI gets them at its frame width (fewer tokens), with the
        // motion grid of the same decoding, made in a worker thread (decoding a full-size JPEG here would hold up
        // every other camera's frames).
        const fit = this.profileName === 'ai' ? await fitFrameAsync(jpeg, prof.width) : { jpeg, grid: null };
        if (this.stopped) return;
        this.frame(fit.jpeg, fit.grid);
      } catch (e) {
        if (this.stopped) return;
        if (this.chainLen > 1) return this.fail(e.message); // the AI's HTTP fallback (liveSources): fail picks what comes next
        this.setStatus('error', e.message); delay = this.backoff();
      }
      if (!this.stopped) this.snapTimer = setTimeout(tick, delay);
    };
    tick();
  }
  // Next retry delay: 2 s, 4 s, 8 s … up to 30 s. A frame resets it (frame()).
  backoff() { streamCounts.restarts++; return Math.min(30000, 2000 * 2 ** this.retry++); }
  scheduleRestart() {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => this.start(), this.backoff());
  }
  // onFrame, onStatus, onVideo: each optional. onVideo(chunk, first): the compressed video (video()).
  subscribe(onFrame, onStatus, onVideo) {
    this.subs++;
    clearTimeout(this.idleTimer);
    if (onFrame) this.on('frame', onFrame);
    if (onVideo) this.on('video', onVideo);
    if (onStatus) { this.on('status', onStatus); onStatus({ key: this.key, status: this.status, error: this.error }); }
    if (onFrame && this.lastFrame && Date.now() - this.lastFrameAt < 5000) onFrame(this.lastFrame, this.lastGray);
    let done = false;
    return () => {
      if (done) return; done = true;
      if (onFrame) this.off('frame', onFrame); if (onVideo) this.off('video', onVideo); if (onStatus) this.off('status', onStatus);
      if (--this.subs <= 0 && !this.stopped) this.idleTimer = setTimeout(() => this.stop(), 15000);
    };
  }
  // again: the same stream is only connected anew (restartProfile), so what it failed with is kept.
  stop(again = false) {
    this.stopped = true;
    clearTimeout(this.restartTimer); clearTimeout(this.snapTimer); clearTimeout(this.idleTimer); clearInterval(this.probeTimer);
    if (this.proc) { const p = this.proc; this.proc = null; endProcess(p); }
    if (pipelines.get(this.key) === this) { pipelines.delete(this.key); if (!again) { failed.delete(this.key); roundErrors.delete(this.key); } }
  }
}

const pipelines = new Map();
// What a stream that is not delivering last failed with, by pipeline key. A stream is 'starting' only until its
// first frame or its first failure: after a failure it stays 'error', with that reason, while it tries again, also
// when its pipeline is connected anew meanwhile (restartProfile with again: the AI's watchdog), until a frame
// comes. So a camera that cannot be reached counts as not delivering all the time, for everything that reads the
// status (the server's health, the pages' online counts, the System tab), and not as fine during each retry. A
// stream starts fresh when its settings changed (restartCamera, checkPlan, restartProfile) or nobody followed it.
const failed = new Map();
// The AI's streams with several live sources (Pipeline fail): what each source failed with in the last whole round
// that gave no picture, by pipeline key; kept, like failed, when the AI's watchdog connects the stream anew.
const roundErrors = new Map();
const STALL_MS = 30000;
const PROBE_MS = 60000; // how often an AI stream on HTTP checks whether its RTSP stream answers again (probe)
const GRAYS_KEPT = 40; // grayscale pictures that wait for their JPEG at most (Pipeline.run pair): 10 s of them
// Since the server started: how often a stream had to be connected again, how many of those were stalls, and the
// damaged pictures not passed on (Pipeline.frame), for metrics.js.
export const streamCounts = { restarts: 0, stalls: 0, damaged: 0 };
const UNREACHABLE = /^(Login failed|Stream path not found|Connection refused|Timed out|Network unreachable|The device answered)/; // explainError's words for a camera that cannot be read at all
setInterval(() => { for (const p of [...pipelines.values()]) { p.checkStall(); p.checkPlan(); } }, 5000).unref();

export const pipelineKey = (camId, profile = 'sub') => `${camId}:${profile}`;

export function getPipeline(camId, profile = 'sub') {
  const key = pipelineKey(camId, profile);
  let p = pipelines.get(key);
  if (!p) {
    const cam = db.cameras.find(c => c.id === camId);
    if (!cam) throw new Error('Camera not found');
    p = new Pipeline(key, cam, profile);
    pipelines.set(key, p);
  }
  return p;
}

// Subscribe to a camera's frames (and, with onVideo, its compressed video) and survive pipeline restarts (settings
// changes). Returns unsubscribe.
export function follow(camId, profile, onFrame, onStatus, onVideo) {
  let unsub = null, closed = false, timer = null;
  const attach = () => {
    if (closed) return;
    let p;
    try { p = getPipeline(camId, profile); }
    catch (e) { onStatus?.({ key: pipelineKey(camId, profile), status: 'error', error: e.message }); return; }
    const onClosed = () => { unsub?.(); unsub = null; timer = setTimeout(attach, 500); };
    p.once('closed', onClosed);
    const u = p.subscribe(onFrame, onStatus, onVideo);
    unsub = () => { p.off('closed', onClosed); u(); };
  };
  attach();
  return () => { closed = true; clearTimeout(timer); unsub?.(); unsub = null; };
}

// Restart every pipeline of a camera (after its settings or its recorder changed).
export function restartCamera(camId) {
  for (const k of [...noCopy]) if (k.startsWith(camId + ':')) noCopy.delete(k); // its streams may be others now
  eased.delete(camId);
  for (const p of [...pipelines.values()]) if (p.camId === camId) { p.stop(); p.emit('closed'); }
}

// Restart the pipelines of one profile for these cameras (after the settings they read changed: the AI's frame
// width, the face stream's fps). Other cameras' pipelines keep running. again: nothing changed, the streams are
// only connected anew (the AI's watchdog): one that was not delivering stays so until it delivers (failed).
export function restartProfile(profile, camIds, again = false) {
  const ids = new Set(camIds);
  for (const p of [...pipelines.values()]) if (p.profileName === profile && ids.has(p.camId)) { p.stop(again); p.emit('closed'); }
}

// Latest frame for a camera: reuse a running pipeline's frame when no older than maxAgeMs, otherwise grab one (one
// grab for everyone who asks within 2 s; from
// the recorder's snapshot when the AI uses snapshots: over a remote link that is often the only part that works).
// stream 'ai': grab from the stream the AI reads (a sub stream connects and decodes much faster than the main one).
// held: video of the camera the server already holds (clips.js heldNow), tried before any new connection: a
// recorder that serves no more streams than it already does still shows the camera's picture (AMOCO Rosedale,
// 2026-12-21: its alert clips' streams ran, 8 of its 13 AI streams and every new connection got no video, and the
// zone editor stayed black for those cameras).
export async function latestFrame(cam, { maxAgeMs = 4000, width = 1280, stream = 'main', held = null } = {}) {
  let best = null;
  for (const p of pipelines.values()) if (p.camId === cam.id && p.lastFrame && Date.now() - p.lastFrameAt < maxAgeMs) { // a 'rec' pipeline has no pictures
    if (!best || PROFILES[p.profileName].width > PROFILES[best.profileName].width) best = p;
  }
  if (best) return best.lastFrame;
  const from = cam.ai?.stream === 'snapshot' ? 'snapshot' : stream === 'ai' ? cam.ai?.stream || 'sub' : 'main';
  // Several askers at the same moment (a snapshot in two browsers, Ask AI, Analyze now) share one grab, from the
  // first live source that answers (RTSP, else HTTP: liveSources).
  const sources = [...(held ? [{ ...held, via: 'Held video' }] : []), ...(from === 'snapshot' ? [sourceFor(cam, 'snapshot')] : liveSources(cam, from))];
  const { jpeg } = await once(`grab:${cam.id}:${from}:${width}:${held ? 1 : 0}`, () => grabFirst(sources, { width }), 2000);
  return jpeg;
}

export function cameraStatus(camId) {
  const list = [...pipelines.values()].filter(p => p.camId === camId);
  if (!list.length) return { status: 'idle' };
  const live = list.find(p => p.status === 'live');
  if (live) return { status: 'live', lastFrameAt: live.lastFrameAt };
  const err = list.find(p => p.status === 'error');
  return err ? { status: 'error', error: err.error } : { status: 'starting' };
}

// Every running stream's ffmpeg with the kind of work it counts for in the CPU split (cpu.js cpuMeter kinds):
// [[pid, 'stream:<profile>:<the stream it reads: main, sub>']].
export const streamPids = () => [...pipelines.values()].filter(p => p.proc?.pid).map(p => [p.proc.pid, `stream:${p.profileName}:${p.streamName}`]);
// via: the live source an AI stream reads now, when it has several (liveSources VIA: 'RTSP', 'RTSP over HTTP', 'HTTP stream', 'HTTP snapshots').
export function pipelineStats() {
  return [...pipelines.values()].map(p => ({ key: p.key, status: p.status, error: p.error, subs: p.subs, frames: p.frames, damaged: p.damaged, bytes: p.bytes, lastFrameAt: p.lastFrameAt, ffmpeg: !!p.proc, via: p.chainLen > 1 ? p.srcVia : '' }));
}
// Whether the compressed video the camera's clips and looks' videos are cut from (videoProfile; look: the AI's own
// stream where the looks' videos are cut from that, lookCopy) had damaged pictures between from and to (times of the
// AI's frames). Known only when the AI's stream carries it: 'rec' has no pictures.
export function damagedBetween(camId, from, to, look = false) {
  const cam = db.cameras.find(c => c.id === camId), p = cam && pipelines.get(pipelineKey(camId, look && lookCopy(cam) ? 'ai' : videoProfile(cam)));
  return !!p?.damage.during(from, to);
}
// The HTTP source a camera's AI reads because its RTSP stream cannot be reached ('RTSP over HTTP', 'HTTP stream',
// 'HTTP snapshots'), or '' (it reads RTSP, or nothing yet).
export function aiVia(camId) {
  const p = pipelines.get(pipelineKey(camId, 'ai'));
  return p && p.via > 0 && p.status === 'live' ? p.srcVia : '';
}

// Stops every pipeline and the helper that starts the one-off ffmpegs; resolves when their ffmpegs have ended
// (runner.js endProcess: at most END_GRACE_MS and a little).
export function stopAll() {
  for (const p of [...pipelines.values()]) p.stop();
  return Promise.all([allEnded(), stopRunner()]);
}
