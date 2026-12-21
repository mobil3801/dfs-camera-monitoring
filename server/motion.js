// Local motion detection, the free first stage before any AI call: a coarse grayscale grid of each frame, and the
// AI's motion gate on it (MotionGate), so the analyzer (and the face worker, motionScore) skip frames in which
// nothing in the scene changed. Also scales down full-size HTTP snapshots (ffmpeg pipelines scale their own frames),
// and runs the picture work that would hold up the server's one thread in a worker thread (imageWork).
import jpeg from 'jpeg-js';
import { Worker } from 'node:worker_threads';

// JPEG -> { width, height, data: RGBA bytes }.
export const decode = buf => jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
// RGBA bytes -> JPEG.
export const encode = (data, width, height, quality = 85) => Buffer.from(jpeg.encode({ data, width, height }, quality).data);

// The motion grid's size: each cell is the mean brightness of its part of the picture. ffmpeg pipelines of the AI
// make the same grid themselves (stream.js outputArgs), so the analyzer does not decode their JPEGs.
export const GW = 64, GH = 36;
// The tracker's grayscale picture (track.js): sub-stream pipelines make it too, so tracking decodes no JPEGs.
export const TRACK_W = 480, TRACK_H = 270;

export const grid = buf => gridOf(decode(buf));

// The grid of an already decoded image (box-averaged, like ffmpeg's area scaling: one noisy pixel changes nothing).
export function gridOf(img) {
  const out = new Uint8Array(GW * GH), sx = img.width / GW, sy = img.height / GH;
  for (let gy = 0; gy < GH; gy++) {
    const y0 = Math.floor(gy * sy), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * sy));
    for (let gx = 0; gx < GW; gx++) {
      const x0 = Math.floor(gx * sx), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * sx));
      let s = 0;
      for (let y = y0; y < y1; y++) for (let x = x0, i = (y * img.width + x0) * 4; x < x1; x++, i += 4) s += img.data[i] * 77 + img.data[i + 1] * 150 + img.data[i + 2] * 29;
      out[gy * GW + gx] = s / ((y1 - y0) * (x1 - x0)) >> 8;
    }
  }
  return out;
}

// Percent of grid cells whose brightness changed noticeably between two frames (0-100). The face worker's
// "nothing moved" check; the AI's motion gate is MotionGate below.
export function motionScore(prev, cur) {
  if (!prev || !cur) return 100;
  let changed = 0;
  for (let i = 0; i < cur.length; i++) if (Math.abs(cur[i] - prev[i]) > 22) changed++;
  return (changed / cur.length) * 100;
}

// The AI's motion gate for one camera (analyzer.js): tells real movement from what a camera picture does by itself.
// It keeps a background (what each cell usually looks like) and each cell's own noise level, and counts a cell as
// moving only when it
//  - differs from the background by clearly more than its usual noise (night grain, compression, a flickering
//    screen or a swaying branch raise that cell's own bar; a clean daylight picture keeps a low one),
//  - after the whole picture's brightness shift is taken out (auto exposure, a cloud, a light dimming), and
//  - has moving neighbours (a person, a car or a hand covers several cells; single cells are noise).
// update(grid, sens) returns { score: percent of the picture moving (0-100), box: [x, y, w, h] of the movement as
// fractions of the picture or null, blank: the frame has no usable picture (blankFrame; such a frame is not learned) }.
// sens: the camera's motion sensitivity (SENSITIVITY): how far a cell must differ to count, times this. The first
// frame is the background, not movement (score 0).
// t: when the frame was taken (ms). Frames come at any rate (4 a second from a sub-stream, a keyframe every few
// seconds, a snapshot every 5 s) and the gate must behave the same at each: how fast it learns is per second
// (LEARN), and a frame that comes sooner than a second after the last one learns only its share of it. A frame
// that comes later learns as one second (what the gate was tuned with); so does every frame when no t is given.
const NOISE_START = 4, NOISE_MAX = 40, MIN_DIFF = 12, NOISE_FACTOR = 3.5, SCENE_CHANGE = 45;
// Per second, [a still cell, a moving one]: how far the background follows the picture, and the noise level the
// cell's difference from it.
const LEARN = { bg: [0.4, 0.08], noise: [0.1, 0.03] };
const share = (a, k) => k === 1 ? a : 1 - (1 - a) ** k;
// Monitoring's "Motion sensitivity" (analysis.motionSensitivity, a camera's own detect.sensitivity): low needs a
// stronger change per cell (ignores shadows and reflections), high a weaker one (dark or low-contrast pictures).
export const SENSITIVITY = { low: 1.5, normal: 1, high: 0.7 };
export class MotionGate {
  constructor() { this.bg = null; this.noise = null; this.t = 0; }
  update(g, sens = 1, t = 0) {
    const n = g.length;
    if (!this.bg || this.bg.length !== n) {
      this.bg = Float32Array.from(g); this.noise = new Float32Array(n).fill(NOISE_START); this.t = t;
      // Working arrays, kept: the gate runs several times a second for every camera.
      this.hist = new Uint16Array(511); this.hot = new Uint8Array(n); this.keep = new Uint8Array(n); this.diff = new Float32Array(n);
      return { score: 0, box: null, blank: blankFrame(g) };
    }
    if (blankFrame(g)) return { score: 0, box: null, blank: true };
    const k = t && this.t ? Math.min(1, Math.max(0, (t - this.t) / 1000)) : 1; this.t = t;
    const { bg, noise, hist, hot, keep, diff } = this;
    hist.fill(0); hot.fill(0); keep.fill(0);
    for (let i = 0; i < n; i++) hist[Math.round(g[i] - bg[i]) + 255]++;
    let shift = -255; for (let c = 0; shift < 255 && (c += hist[shift + 255]) < n / 2; shift++);
    let raw = 0;
    for (let i = 0; i < n; i++) { diff[i] = Math.abs(g[i] - bg[i] - shift); if (diff[i] > sens * Math.max(MIN_DIFF, NOISE_FACTOR * noise[i])) { hot[i] = 1; raw++; } }
    let moving = 0, x0 = GW, y0 = GH, x1 = -1, y1 = -1;
    for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
      const i = y * GW + x; if (!hot[i]) continue;
      let near = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if ((dx || dy) && xx >= 0 && yy >= 0 && xx < GW && yy < GH && hot[yy * GW + xx]) near++;
      }
      if (near < 2) continue;
      keep[i] = 1; moving++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    // The whole picture changed (lights on or off, day/night switch, the camera moved): that is one event, and the
    // new picture is the background from here on.
    const sceneChange = raw * 100 / n >= SCENE_CHANGE;
    // A still cell follows the picture fast and learns its noise; a moving one slowly, so a person who stops
    // stays "movement" for some seconds, and a cell that never stops (a screen, a fan) ends up ignored.
    const bgStill = share(LEARN.bg[0], k), bgMoving = share(LEARN.bg[1], k), noiseStill = share(LEARN.noise[0], k), noiseMoving = share(LEARN.noise[1], k);
    for (let i = 0; i < n; i++) {
      const d = Math.min(NOISE_MAX, diff[i]);
      bg[i] += (g[i] - bg[i]) * (sceneChange ? 1 : keep[i] ? bgMoving : bgStill);
      noise[i] += (d - noise[i]) * (keep[i] ? noiseMoving : noiseStill);
    }
    return { score: moving * 100 / n, box: moving ? [x0 / GW, y0 / GH, (x1 - x0 + 1) / GW, (y1 - y0 + 1) / GH] : null, blank: false };
  }
}
// How much of a still picture differs from an earlier still one (ref, cur: their grids), in percent of the picture,
// as the gate above counts it (a gate whose background is the earlier one). skip: boxes ([x, y, w, h], fractions) left
// out of it, such as the people in view then and now, who are no change of the scene (the analyzer's look at a
// picture at rest: analyzer.js restChanged).
export function gridChange(ref, cur, sens = 1, skip = []) {
  const c = Uint8Array.from(cur);
  for (const [x, y, w, h] of skip) {
    const x1 = Math.min(GW, Math.ceil((x + w) * GW)), y1 = Math.min(GH, Math.ceil((y + h) * GH));
    for (let gy = Math.max(0, Math.floor(y * GH)); gy < y1; gy++) for (let gx = Math.max(0, Math.floor(x * GW)); gx < x1; gx++) c[gy * GW + gx] = ref[gy * GW + gx];
  }
  const gate = new MotionGate();
  gate.update(ref);
  return gate.update(c, sens).score;
}
// A frame with no usable picture: one even surface (a covered lens, a black frame: every cell within a few
// brightness steps of the mean), or a broken one, where the decoder filled a large part with a single flat color
// after a damaged video packet (a third of the cells with exactly the same mid brightness; real surfaces never are,
// and black night areas or a blown-out sky do not count).
export function blankFrame(g) {
  let s = 0, s2 = 0;
  const hist = new Uint16Array(256);
  for (let i = 0; i < g.length; i++) { s += g[i]; s2 += g[i] * g[i]; hist[g[i]]++; }
  const m = s / g.length;
  if (s2 / g.length - m * m < 9) return true;
  for (let v = 20; v <= 235; v++) if (hist[v] >= g.length / 3) return true;
  return false;
}

// A JPEG at most `width` pixels wide (box-averaged), or the same buffer when it already fits.
export const fitWidth = (buf, width) => fit(decode(buf), buf, width);
// A full-size snapshot as the AI's pipeline passes it on, from one decoding: { jpeg: at most `width` pixels wide,
// grid: its motion grid }.
export function fitFrame(buf, width) { const img = decode(buf); return { jpeg: fit(img, buf, width), grid: gridOf(img) }; }
// img: buf, decoded.
function fit(img, buf, width) {
  if (img.width <= width) return buf;
  const w = width, h = Math.max(1, Math.round(img.height * width / img.width));
  const out = new Uint8Array(w * h * 4), sx = img.width / w, sy = img.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0, i = (yy * img.width + x0) * 4; xx < x1; xx++, i += 4) { r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; }
      const n = (y1 - y0) * (x1 - x0), o = (y * w + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return encode(out, w, h);
}

// ---------- detection models' input and output ----------
// A decoded picture as the local detection models take it (face-worker.js YuNet, detector-worker.js YOLOX): scaled
// (bilinear) into a size x size square at its top left, the rest of the square `pad`, as blue, green and red planes
// of 0-255. The source columns and weights are worked out once per picture (this runs for every pixel). Returns
// { data: Float32Array(3 * size * size), scale: model pixels per picture pixel }.
export function letterbox(img, size, pad = 0) {
  const W = img.width, H = img.height, d = img.data;
  const s = Math.min(size / W, size / H), w = Math.round(W * s), h = Math.round(H * s);
  const t = new Float32Array(3 * size * size), plane = size * size;
  if (pad) t.fill(pad);
  const cx0 = new Int32Array(w), cx1 = new Int32Array(w), cfx = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const sx = Math.min(W - 1, Math.max(0, (x + 0.5) / s - 0.5)), x0 = sx | 0;
    cx0[x] = x0 * 4; cx1[x] = Math.min(W - 1, x0 + 1) * 4; cfx[x] = sx - x0;
  }
  for (let y = 0; y < h; y++) {
    const sy = Math.min(H - 1, Math.max(0, (y + 0.5) / s - 0.5)), y0 = sy | 0, fy = sy - y0;
    const r0 = y0 * W * 4, r1 = Math.min(H - 1, y0 + 1) * W * 4, row = y * size;
    for (let x = 0; x < w; x++) {
      const a = r0 + cx0[x], b = r0 + cx1[x], c = r1 + cx0[x], e = r1 + cx1[x], fx = cfx[x], o = row + x;
      const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
      t[o] = d[a + 2] * w00 + d[b + 2] * w01 + d[c + 2] * w10 + d[e + 2] * w11;
      t[plane + o] = d[a + 1] * w00 + d[b + 1] * w01 + d[c + 1] * w10 + d[e + 1] * w11;
      t[2 * plane + o] = d[a] * w00 + d[b] * w01 + d[c] * w10 + d[e] * w11;
    }
  }
  return { data: t, scale: s };
}
// Bilinear sample of channel c at (x, y), in pixels, of a decoded picture (clamped to its edges): face-worker.js's
// aligned faces and thumbnails, detector-worker.js's plate cuts.
export function sample(img, x, y, c) {
  const W = img.width, H = img.height, d = img.data;
  x = Math.min(W - 1, Math.max(0, x)); y = Math.min(H - 1, Math.max(0, y));
  const x0 = x | 0, y0 = y | 0, x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1), fx = x - x0, fy = y - y0;
  const a = d[(y0 * W + x0) * 4 + c], b = d[(y0 * W + x1) * 4 + c], e = d[(y1 * W + x0) * 4 + c], f = d[(y1 * W + x1) * 4 + c];
  return (a * (1 - fx) + b * fx) * (1 - fy) + (e * (1 - fx) + f * fx) * fy;
}
// Intersection over union of two boxes { x, y, w, h }.
export const iou = (a, b) => {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const i = x * y; return i / (a.w * a.h + b.w * b.h - i || 1);
};
// Non-maximum suppression: of detections ({ x, y, w, h, score }) that overlap more than `limit` (iou), only the
// surest stays. rivals(a, b): whether two detections compete at all (by default all do; per class for objects).
export function nms(found, limit, rivals = () => true) {
  const keep = [];
  for (const f of [...found].sort((a, b) => b.score - a.score)) if (keep.every(k => !rivals(k, f) || iou(k, f) < limit)) keep.push(f);
  return keep;
}

// ---------- picture work off the main thread ----------
// Decoding and encoding a JPEG in JavaScript takes from a tenth of a second (a full-size snapshot) to half a second
// (a 1280 px frame with zones to outline), and while it runs on the server's one thread every camera's frames, every
// page and every API call wait. So that work goes to one worker thread (image-worker.js), started on first use.
// imageWork(msg) resolves to the worker's reply, or to null when the worker cannot be used (the caller then does the
// work itself). The worker keeps the program running only while a job is out (ref/unref: a 'message' listener alone
// would hold it open for good, which a test run never ends on).
let worker = null, seq = 0;
const waiting = new Map(); // id -> resolve
function imageWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./image-worker.js', import.meta.url));
  worker.on('message', m => { waiting.get(m.id)?.(m); waiting.delete(m.id); if (!waiting.size) worker?.unref(); });
  const fail = () => { worker = null; for (const done of waiting.values()) done(null); waiting.clear(); };
  worker.on('error', fail); worker.on('exit', fail);
  return worker;
}
export const imageWork = msg => new Promise(resolve => {
  const id = ++seq; waiting.set(id, resolve);
  try { const w = imageWorker(); w.ref(); w.postMessage({ ...msg, id }); } catch { waiting.delete(id); resolve(null); }
});
// fitFrame in the worker thread (the AI's snapshot polling, stream.js). Rejects when the picture cannot be decoded.
export async function fitFrameAsync(buf, width) {
  const r = await imageWork({ jpeg: buf, fit: width });
  if (r?.error) throw new Error(r.error);
  return r ? { jpeg: Buffer.from(r.jpeg), grid: r.grid } : fitFrame(buf, width);
}
